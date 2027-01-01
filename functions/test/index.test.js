const {describe, it, afterEach, beforeEach} = require("node:test");
const assert = require("node:assert");
const firebaseTest = require("firebase-functions-test")();

// We need to import the function after initializing firebase-functions-test
const {isAlreadyProcessed, retrieveMonthlyStrollerDistance, db} = require("../index");
const {getActivityDataForMonth, writeMonthlyData} = require("../monthlyData");

describe("isAlreadyProcessed", () => {
  afterEach(() => {
    firebaseTest.cleanup();
  });

  it("should return false for null or undefined description", () => {
    assert.strictEqual(isAlreadyProcessed(null), false);
    assert.strictEqual(isAlreadyProcessed(undefined), false);
    assert.strictEqual(isAlreadyProcessed(""), false);
  });

  it("should return false for description without any processed markers", () => {
    const description = "Just a regular activity description";
    assert.strictEqual(isAlreadyProcessed(description), false);
  });

  it("should return true for description with 'StrollerStats.com -' marker", () => {
    const description = `Easy morning run with the kids

#strollerstats
StrollerStats.com - Monthly stats updated`;
    assert.strictEqual(isAlreadyProcessed(description), true);
  });

  it("should return true for description with '| StrollerStats' marker", () => {
    const description = `Traded off stroller with partner, so probably 2.75 miles with the stroller

#strollerstats(2.75)
15.2 January stroller run miles | StrollerStats`;
    assert.strictEqual(isAlreadyProcessed(description), true);
  });

  it("should return true for description with '| strollerstats' marker", () => {
    const description = `Hill repeats at the park
#strollerstats
8.5 February stroller walk miles | strollerstats`;
    assert.strictEqual(isAlreadyProcessed(description), true);
  });

  it("should return true for description with '| https://www.strollerstats.com' marker", () => {
    const description = `4x20s hills
#StrollerStats
12.3 March stroller run miles | https://www.strollerstats.com`;
    assert.strictEqual(isAlreadyProcessed(description), true);
  });

  it("should return true when marker appears in middle of description", () => {
    const description = `6am run before work
#strollerstats(1.5)
10.5 April stroller run miles | StrollerStats
Great way to start the day!`;
    assert.strictEqual(isAlreadyProcessed(description), true);
  });

  it("should handle case sensitivity correctly", () => {
    // These SHOULD match (exact case)
    assert.strictEqual(isAlreadyProcessed("contains | strollerstats marker"), true);
  });
});


describe("retrieveMonthlyStrollerDistance", () => {
  beforeEach(async () => {
    // Clear activities collection
    const snapshot = await db.collection("activities").get();
    await Promise.all(snapshot.docs.map((doc) => doc.ref.delete()));
  });

  afterEach(() => {
    firebaseTest.cleanup();
  });

  it("includes historical stroller activities where is_pack is missing", async () => {
    const userId = "user_123";
    const sportType = "Run";

    const startDate = new Date("2025-01-15T08:00:00Z").toISOString();

    // Historical stroller activity (NO is_pack field)
    await db.collection("activities").add({
      user_id: userId,
      sport_type: sportType,
      start_date: startDate,
      distance: 5000, // meters
      is_stroller: true,
      // is_pack intentionally missing
    });

    // Pack activity that should NOT be included
    await db.collection("activities").add({
      user_id: userId,
      sport_type: sportType,
      start_date: startDate,
      distance: 3000,
      is_stroller: false,
      is_pack: true,
    });

    const recentActivity = {
      user_id: userId,
      sport_type: sportType,
      start_date: startDate,
    };

    const total = await retrieveMonthlyStrollerDistance(
        recentActivity,
        false, // miles
    );

    // 5000 meters ≈ 3.11 miles
    assert.strictEqual(Number(total), 3.11);
  });

  it("combines Run and TrailRun stroller distance for a run activity", async () => {
    const userId = "user_456";
    const startDate = new Date("2025-01-15T08:00:00Z").toISOString();

    // Road run
    await db.collection("activities").add({
      user_id: userId,
      sport_type: "Run",
      start_date: startDate,
      distance: 5000, // meters
      is_stroller: true,
      is_pack: false,
    });

    // Trail run in the same month should be added to the run total
    await db.collection("activities").add({
      user_id: userId,
      sport_type: "TrailRun",
      start_date: startDate,
      distance: 3000, // meters
      is_stroller: true,
      is_pack: false,
    });

    // A walk that must NOT be counted toward the run total
    await db.collection("activities").add({
      user_id: userId,
      sport_type: "Walk",
      start_date: startDate,
      distance: 2000,
      is_stroller: true,
      is_pack: false,
    });

    // Triggered by either run type, the total should cover both
    const fromRun = await retrieveMonthlyStrollerDistance(
        {user_id: userId, sport_type: "Run", start_date: startDate}, false);
    const fromTrailRun = await retrieveMonthlyStrollerDistance(
        {user_id: userId, sport_type: "TrailRun", start_date: startDate}, false);

    // 8000 meters ≈ 4.97 miles
    assert.strictEqual(Number(fromRun), 4.97);
    assert.strictEqual(Number(fromTrailRun), 4.97);
  });

  it("sums only walks for a walk activity", async () => {
    const userId = "user_789";
    const startDate = new Date("2025-01-15T08:00:00Z").toISOString();

    await db.collection("activities").add({
      user_id: userId,
      sport_type: "Walk",
      start_date: startDate,
      distance: 4000, // meters
      is_stroller: true,
      is_pack: false,
    });

    // Runs must not leak into the walk total
    await db.collection("activities").add({
      user_id: userId,
      sport_type: "Run",
      start_date: startDate,
      distance: 5000,
      is_stroller: true,
      is_pack: false,
    });

    const total = await retrieveMonthlyStrollerDistance(
        {user_id: userId, sport_type: "Walk", start_date: startDate}, false);

    // 4000 meters ≈ 2.49 miles
    assert.strictEqual(Number(total), 2.49);
  });
});

describe("getActivityDataForMonth", () => {
  beforeEach(async () => {
    const snapshot = await db.collection("activities").get();
    await Promise.all(snapshot.docs.map((doc) => doc.ref.delete()));
  });

  afterEach(() => {
    firebaseTest.cleanup();
  });

  it("rolls TrailRun into run_distance and keeps walks separate", async () => {
    const userId = 12345;
    const monthStart = new Date("2025-01-01T00:00:00Z");
    const startDate = "2025-01-15T08:00:00Z";

    await db.collection("activities").add({
      user_id: userId,
      sport_type: "Run",
      start_date: startDate,
      distance: 5000,
      is_stroller: true,
      is_pack: false,
    });
    await db.collection("activities").add({
      user_id: userId,
      sport_type: "TrailRun",
      start_date: startDate,
      distance: 3000,
      is_stroller: true,
      is_pack: false,
    });
    await db.collection("activities").add({
      user_id: userId,
      sport_type: "Walk",
      start_date: startDate,
      distance: 2000,
      is_stroller: true,
      is_pack: false,
    });

    const data = await getActivityDataForMonth(userId, "Tester", monthStart, db);

    // Distances stay in meters here (conversion happens on read elsewhere).
    assert.strictEqual(data.run_distance, 8000);
    assert.strictEqual(data.walk_distance, 2000);
    // No junk trailrun_distance field should be created.
    assert.strictEqual(data.trailrun_distance, undefined);
  });
});

describe("writeMonthlyData", () => {
  const userId = 777;
  const leaderboardRow = async (month) => {
    const doc = await db.collection("leaderboard").doc(month)
        .collection("monthly-data").doc(userId.toString()).get();
    return doc.data();
  };
  const addRun = (startDate, distance) => db.collection("activities").add({
    user_id: userId,
    sport_type: "Run",
    start_date: startDate,
    distance,
    is_stroller: true,
    is_pack: false,
  });

  beforeEach(async () => {
    for (const path of ["activities", "users",
      "leaderboard/2026-12/monthly-data",
      "leaderboard/2027-1/monthly-data"]) {
      const snapshot = await db.collection(path).get();
      await Promise.all(snapshot.docs.map((doc) => doc.ref.delete()));
    }
    await db.collection("users").doc(userId.toString()).set({
      user_id: userId, first_name: "Tester", opted_in_leaderboard: true,
    });
  });

  it("counts a Dec 31 run uploaded after the UTC month rollover", async () => {
    await addRun("2026-12-20T18:00:00Z", 20000);
    // 3pm Pacific job, still December in UTC
    await writeMonthlyData(db, new Date("2026-12-31T23:00:00Z"));
    assert.strictEqual((await leaderboardRow("2026-12")).run_distance, 20000);

    // Run started 2:47pm Pacific, uploaded after 4pm (January in UTC); last job of the grace period
    await addRun("2026-12-31T22:47:00Z", 11000);
    await writeMonthlyData(db, new Date("2027-01-03T23:00:00Z"));

    assert.strictEqual((await leaderboardRow("2026-12")).run_distance, 31000);
    assert.strictEqual((await leaderboardRow("2027-1")).run_distance, 0);
  });

  it("leaves the previous month alone once the grace period ends", async () => {
    await addRun("2026-12-20T18:00:00Z", 20000);
    await writeMonthlyData(db, new Date("2027-01-04T00:00:00Z"));
    assert.strictEqual(await leaderboardRow("2026-12"), undefined);
    assert.strictEqual((await leaderboardRow("2027-1")).run_distance, 0);
  });
});
