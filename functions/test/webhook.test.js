/* eslint-disable max-len */
const {describe, it, beforeEach} = require("node:test");
const assert = require("node:assert");

// Replace node-fetch before index.js loads it, so no test can reach Strava.
let strava;
const calls = [];
const reply = (status, body = {}) => ({ok: status < 300, status, json: async () => body});
require.cache[require.resolve("node-fetch")] = {
  exports: async (url, options = {}) => {
    const method = options.method || "GET";
    calls.push({url, method, body: options.body && JSON.parse(options.body)});
    if (url.endsWith("/oauth/token")) return strava.token;
    return method === "PUT" ? strava.put : strava.activity;
  },
};
const {db, parseWebhookEvent, processWebhookEvent, processStravaEvent, stravaWebhookv2} = require("../index");

const USER = 501;
const ACTIVITY = 9001;
const event = (fields) => ({
  object_type: "activity", object_id: ACTIVITY, aspect_type: "create",
  owner_id: USER, event_time: 1798846176, ...fields,
});
const stravaActivity = (fields) => ({
  id: ACTIVITY, name: "Park loop", distance: 5000, sport_type: "Run",
  start_date: "2027-01-10T18:00:00Z", average_speed: 3, athlete: {id: USER},
  description: "#strollerstats", ...fields,
});
const stored = async () => (await db.collection("activities").doc(`${ACTIVITY}`).get()).data();
const storeActivity = (userId = USER) => db.collection("activities").doc(`${ACTIVITY}`)
    .set({activity_id: ACTIVITY, user_id: userId, distance: 5000, is_stroller: true});
const user = async () => (await db.collection("users").doc(`${USER}`).get()).data();
const puts = () => calls.filter((call) => call.method === "PUT");

beforeEach(async () => {
  for (const name of ["activities", "users", "webhook_events"]) {
    const snapshot = await db.collection(name).get();
    await Promise.all(snapshot.docs.map((doc) => doc.ref.delete()));
  }
  await db.collection("users").doc(`${USER}`).set({
    user_id: USER, first_name: "Tester", refresh_token: "old", access_token: "a0", opted_in_leaderboard: true,
  });
  calls.length = 0;
  strava = {
    token: reply(200, {access_token: "a1", refresh_token: "new", expires_at: 123}),
    activity: reply(200, stravaActivity()),
    put: reply(200),
  };
});

describe("processWebhookEvent", () => {
  it("stores a new activity and waits for the description update", async () => {
    await processWebhookEvent(event(), Date.now());
    assert.strictEqual((await stored()).distance, 5000);
    assert.match(puts()[0].body.description, /^#strollerstats\n3\.11 January stroller run miles/);
  });

  it("saves rotated tokens without touching other user fields", async () => {
    await processWebhookEvent(event(), Date.now());
    const saved = await user();
    assert.strictEqual(saved.refresh_token, "new");
    assert.strictEqual(saved.access_token, "a1");
    assert.strictEqual(saved.opted_in_leaderboard, true);
  });

  it("keeps the stored tokens when a refresh fails", async () => {
    strava.token = reply(500, {message: "error"});
    await assert.rejects(processWebhookEvent(event(), Date.now()));
    assert.strictEqual((await user()).refresh_token, "old");
  });

  it("retries a rejected refresh token at first, then drops the event", async () => {
    strava.token = reply(400, {message: "Bad Request", errors: [{resource: "RefreshToken", code: "invalid"}]});
    await assert.rejects(processWebhookEvent(event(), Date.now()));
    await processWebhookEvent(event(), Date.now() - 11 * 60 * 1000);
  });

  it("keeps retrying other token errors, such as bad app credentials", async () => {
    strava.token = reply(401, {message: "Authorization Error", errors: [{resource: "Application", code: "invalid"}]});
    await assert.rejects(processWebhookEvent(event(), Date.now() - 11 * 60 * 1000));
  });

  it("removes an activity that is gone from Strava", async () => {
    await storeActivity();
    strava.activity = reply(404);
    await processWebhookEvent(event({aspect_type: "delete"}), Date.now());
    assert.strictEqual(await stored(), undefined);
  });

  it("keeps an activity when a forged delete names one that still exists", async () => {
    await storeActivity();
    await processWebhookEvent(event({aspect_type: "delete"}), Date.now());
    assert.ok(await stored());
  });

  it("never removes another user's activity", async () => {
    await storeActivity(777);
    strava.activity = reply(404);
    await processWebhookEvent(event({aspect_type: "delete"}), Date.now());
    assert.ok(await stored());
  });

  it("ignores an activity that belongs to someone else", async () => {
    strava.activity = reply(200, stravaActivity({athlete: {id: 777}}));
    await processWebhookEvent(event(), Date.now());
    assert.strictEqual(await stored(), undefined);
    assert.strictEqual(puts().length, 0);
  });

  it("removes an activity whose hashtag was removed", async () => {
    await storeActivity();
    strava.activity = reply(200, stravaActivity({description: "no tag"}));
    await processWebhookEvent(event({aspect_type: "update"}), Date.now());
    assert.strictEqual(await stored(), undefined);
  });

  it("throws to retry, and removes nothing, when Strava returns an error", async () => {
    await storeActivity();
    for (const status of [401, 429, 500]) {
      strava.activity = reply(status);
      await assert.rejects(processWebhookEvent(event({aspect_type: "update"}), Date.now()), new RegExp(status));
      assert.ok(await stored());
    }
  });

  it("retries a rate-limited description update but not a refused one", async () => {
    strava.put = reply(429);
    await assert.rejects(processWebhookEvent(event(), Date.now()));
    strava.put = reply(403);
    await processWebhookEvent(event(), Date.now());
  });

  it("handles a hashtag in the title with no description", async () => {
    strava.activity = reply(200, stravaActivity({name: "Loop #strollerstats", description: null}));
    await processWebhookEvent(event(), Date.now());
    assert.match(puts()[0].body.description, /^3\.11 January/);
  });

  it("leaves data alone when a user disconnects, and ignores unknown users", async () => {
    await storeActivity();
    await processWebhookEvent(event({object_type: "athlete", object_id: USER, aspect_type: "update"}), Date.now());
    await processWebhookEvent(event({owner_id: 999}), Date.now());
    assert.ok(await stored());
    assert.ok(await user());
    assert.strictEqual(calls.length, 0);
  });
});

describe("processStravaEvent", () => {
  it("keeps a failed event for retry and deletes it once handled", async () => {
    const ref = db.collection("webhook_events").doc("e1");
    await ref.set(event());
    const data = await ref.get();

    strava.activity = reply(500);
    await assert.rejects(processStravaEvent.run({data}));
    assert.ok((await ref.get()).exists);

    strava.activity = reply(200, stravaActivity());
    await processStravaEvent.run({data});
    assert.strictEqual((await ref.get()).exists, false);
    assert.ok(await stored());
  });

  it("is deployed with retries on", () => {
    assert.strictEqual(processStravaEvent.__endpoint.eventTrigger.retry, true);
  });
});

describe("stravaWebhookv2", () => {
  const post = (body) => new Promise((resolve, reject) => {
    const response = {
      statusCode: 200,
      status(code) {
        this.statusCode = code;
        return this;
      },
      send() {
        resolve(this.statusCode);
      },
      on() {},
    };
    Promise.resolve(stravaWebhookv2({method: "POST", body, query: {}, headers: {}}, response)).catch(reject);
  });

  it("saves the event once and replies without calling Strava", async () => {
    assert.strictEqual(await post(event({updates: {title: "x"}})), 200);
    assert.strictEqual(await post(event()), 200);
    const saved = await db.collection("webhook_events").get();
    assert.strictEqual(saved.size, 1);
    assert.deepStrictEqual(saved.docs[0].data(), event());
    assert.strictEqual(calls.length, 0);
  });

  it("rejects malformed events", async () => {
    assert.strictEqual(await post({owner_id: "../x"}), 400);
    assert.strictEqual(parseWebhookEvent(undefined), null);
    assert.strictEqual(parseWebhookEvent(event({object_id: "1/2"})), null);
  });
});
