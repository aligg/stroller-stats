/* eslint-disable max-len, camelcase */

// The Firebase Admin SDK to access Firestore.
const admin = require("firebase-admin");
const {applicationDefault} = require("firebase-admin/app");

const {getAuth} = require("firebase-admin/auth");
const {writeMonthlyData} = require("./monthlyData");
const {computeRollup} = require("./rollup");


const firebaseConfig = {
  apiKey: process.env.REACT_APP_FIREBASE_KEY,
  authDomain: "stroller-stats.firebaseapp.com",
  projectId: "stroller-stats",
  storageBucket: "stroller-stats.appspot.com",
  messagingSenderId: "958011019232",
  appId: "1:958011019232:web:70b9bc995f933a4c782585",
  measurementId: "G-L9CK7DZZQH",
  credential: applicationDefault(),
};
if (!admin.apps.length) {
  admin.initializeApp(firebaseConfig);
}
const {onRequest} = require("firebase-functions/v2/https");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const {onDocumentCreated} = require("firebase-functions/v2/firestore");
const {logger} = require("firebase-functions");
const fetch = require("node-fetch");
const db = admin.firestore();
const express = require("express");
const app = express();
const cors = require("cors")({origin: true});

// Constants
const STROLLER_STATS_URL = "https://www.strollerstats.com";
const RUN_TYPES = ["Run", "TrailRun"];
app.use(cors);

/**
 * Express middleware: verifies the Firebase ID token in the Authorization
 * header and sets request.userId to the signed-in Strava athlete id.
 * @param {object} request
 * @param {object} res
 * @param {function} next
 * @return {void}
 */
const requireAuth = async (request, res, next) => {
  const match = (request.get("Authorization") || "").match(/^Bearer (.+)$/);
  if (!match) {
    return res.status(401).send({error: "Missing auth token"});
  }
  try {
    const decoded = await getAuth().verifyIdToken(match[1]);
    request.userId = decoded.uid;
    return next();
  } catch (error) {
    logger.info("Rejected auth token:", error.code);
    return res.status(401).send({error: "Invalid auth token"});
  }
};

/**
 * Call to Strava to get a fresh access token
 * @param {number} refreshToken
 * @param {string} grantType
 * @return {number}
 */
const getAccessToken = async (refreshToken, grantType) => {
  const params = {
    client_id: process.env.STRAVA_CLIENT_ID,
    client_secret: process.env.STRAVA_CLIENT_SECRET,
    grant_type: grantType,
  };
  if (grantType === "refresh_token") {
    params.refresh_token = refreshToken;
  } else {
    params.code = refreshToken;
  }
  const response = await fetch("https://www.strava.com/oauth/token", {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify(params)});
  const data = await response.json();
  return data;
};

/**
 * Gets a working access token for a user and saves the tokens Strava returns.
 * Strava can rotate the refresh token, which invalidates the old one at once.
 * @param {object} userDoc Firestore snapshot of the user
 * @return {string} access token
 */
const refreshAccessToken = async (userDoc) => {
  const tokenResp = await getAccessToken(userDoc.get("refresh_token"), "refresh_token");
  if (!tokenResp.access_token || !tokenResp.refresh_token) {
    const error = new Error(`Strava token refresh failed: ${tokenResp.message}`);
    error.isInvalidRefreshToken = (tokenResp.errors || []).some((e) => e.resource === "RefreshToken");
    throw error;
  }
  await userDoc.ref.update({
    access_token: tokenResp.access_token,
    refresh_token: tokenResp.refresh_token,
    expires_at: tokenResp.expires_at,
  });
  return tokenResp.access_token;
};

const getPartialDistance = (text) => {
  if (!text) return null;

  const regex = /#?(?:strollerstats|strollermiles)\(([0-9.]+)\)/i;
  const match = text.match(regex);

  if (match !== null && !isNaN(Number(match[1]))) {
    logger.info(`Got partial as ${Number(match[1])}`);
    return Number(match[1]);
  }

  return null;
};


const formatActivity = (data, isKilometersUser) => {
  let isStroller = false;
  let isPack = false;

  const description = (data["description"] || "").toLowerCase();
  const title = (data["name"] || "").toLowerCase();

  isStroller =
    description.includes("#strollerstats") ||
    description.includes("#strollermiles") ||
    title.includes("#strollerstats") ||
    title.includes("#strollermiles");

  isPack =
    description.includes("#packmiles") ||
    description.includes("#packstats") ||
    title.includes("#packmiles") ||
    title.includes("#packstats");

  // Stroller always wins over pack
  if (isStroller) {
    isPack = false;
  }

  logger.info(
      `Evaluated isStroller as: ${isStroller} for activity ${data["id"]} (isPack: ${isPack})`,
  );

  const partialDistance = getPartialDistance(data["description"]);
  let distance = data["distance"];
  if (partialDistance !== null) {
    if (getMeters(partialDistance, isKilometersUser) < distance) {
      distance = getMeters(partialDistance, isKilometersUser);
    }
  }

  return {
    activity_id: data["id"],
    title: data["name"],
    distance,
    sport_type: data["sport_type"],
    start_date: data["start_date"],
    average_speed: data["average_speed"],
    user_id: data["athlete"]["id"],
    description: data["description"],
    is_stroller: isStroller,
    is_pack: isPack,
  };
};

/**
 * Fetches an activity from Strava.
 * @param {string} accessToken
 * @param {number} activityId
 * @param {boolean} isKilometersUser
 * @return {object|null} null if the activity is gone or no longer visible to us
 */
const getActivity = async (accessToken, activityId, isKilometersUser) => {
  const response = await fetch(`https://www.strava.com/api/v3/activities/${activityId}?include_all_efforts=false`, {
    headers: {authorization: `Bearer ${accessToken}`},
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`Strava returned ${response.status} for activity ${activityId}`);
  }
  return formatActivity(await response.json(), isKilometersUser);
};

const addActivityToDB = async (activityData) => {
  if (activityData.is_stroller &&
    (RUN_TYPES.includes(activityData.sport_type) || activityData.sport_type === "Walk")) {
    await db.collection("activities").doc(activityData.activity_id.toString())
        .set(activityData).then(() => {
          logger.info("Wrote to DB with stroller activity", activityData.activity_id);
        });
    return 1;
  } else if (activityData.is_pack && (activityData.sport_type === "Walk" || activityData.sport_type === "Hike")) {
    await db.collection("activities").doc(activityData.activity_id.toString())
        .set(activityData).then(() => {
          logger.info("Wrote to DB with pack activity", activityData.activity_id);
        });
    return 1;
  } else {
    // eslint-disable-next-line max-len
    logger.info(`Skipped write to DB for ${activityData.activity_id} sport type ${activityData.sport_type}`);
    return 0;
  }
};

const retrieveMonthlyPackDistance = async (recentActivity, isKilometersUser = false) => {
  const userId = recentActivity.user_id;
  const date = new Date(recentActivity.start_date);
  const startOfMonth = new Date(date.getFullYear(),
      date.getMonth(), 1).toISOString();
  const startOfNextMonth = new Date(date.getFullYear(),
      date.getMonth() + 1, 1).toISOString();

  const activityRef = db.collection("activities")
      .where("user_id", "==", userId)
      .where("start_date", ">=", startOfMonth)
      .where("start_date", "<", startOfNextMonth)
      .where("is_pack", "==", true);

  const activities = await activityRef.get();

  let totalMeters = 0;
  for (const doc of activities.docs) {
    totalMeters += doc.data().distance;
  }

  return getDistance(totalMeters, isKilometersUser).toFixed(2);
};

const retrieveMonthlyStrollerDistance = async (recentActivity, isKilometersUser = false) => {
  const userId = recentActivity.user_id;
  // Treat all run types as one: a run activity sums every RUN_TYPES variant
  // (Run + TrailRun) for the month.
  const sportTypes = RUN_TYPES.includes(recentActivity.sport_type) ?
    RUN_TYPES : [recentActivity.sport_type];
  const date = new Date(recentActivity.start_date);
  const startOfMonth = new Date(date.getFullYear(),
      date.getMonth(), 1).toISOString();
  const startOfNextMonth = new Date(date.getFullYear(),
      date.getMonth() + 1, 1).toISOString();

  let totalMeters = 0;
  for (const sportType of sportTypes) {
    const activityRef = db.collection("activities")
        .where("user_id", "==", userId)
        .where("sport_type", "==", sportType)
        .where("start_date", ">=", startOfMonth)
        .where("start_date", "<", startOfNextMonth)
        .where("is_stroller", "==", true);
    const activities = await activityRef.get();

    for (const doc of activities.docs) {
      const data = doc.data();
      totalMeters += data.distance;
    }
  }
  const totalDistance = getDistance(totalMeters, isKilometersUser);
  const roundedTotalDistance = totalDistance.toFixed(2);
  logger.info(`Got total distance ${roundedTotalDistance}. isKilometers: ${isKilometersUser}`);

  return roundedTotalDistance;
};

/**
 * Check if an activity description has already been processed by StrollerStats
 * @param {string} description - The activity description to check
 * @return {boolean} - True if already processed, false otherwise
 */
const isAlreadyProcessed = (description) => {
  if (!description) return false;

  const alreadyProcessedMarkers = [
    "StrollerStats.com -",
    "| StrollerStats",
    "| strollerstats",
    `| ${STROLLER_STATS_URL}`,
  ];

  return alreadyProcessedMarkers.some((marker) => {
    return description.includes(marker);
  });
};

const updateDescription = async (recentActivity, accessToken) => {
  // Null when the hashtag is only in the title.
  const description = recentActivity.description || "";

  // if already wrote, exit
  if (isAlreadyProcessed(description)) {
    logger.info("already processed");
    return;
  }
  const userId = recentActivity.user_id;
  const isKilometersUser = await getIsKilometersUser(userId);
  const distanceUnit = isKilometersUser ? "kilometers" : "miles";
  const activityId = recentActivity.activity_id;
  const currMonth = new Date(recentActivity.start_date).toLocaleString("default", {month: "long"});

  const prefix = description ? `${description}\n` : "";
  let totalDistance;
  let updatedDescription;

  if (recentActivity.is_pack) {
    totalDistance = await retrieveMonthlyPackDistance(recentActivity, isKilometersUser);
    updatedDescription = prefix.concat(`${totalDistance} ${currMonth} pack ${distanceUnit} | ${STROLLER_STATS_URL}`);
  } else {
    totalDistance = await retrieveMonthlyStrollerDistance(recentActivity, isKilometersUser);
    const activityName = RUN_TYPES.includes(recentActivity.sport_type) ? "run" : "walk";
    updatedDescription = prefix.concat(`${totalDistance} ${currMonth} stroller ${activityName} ${distanceUnit} | ${STROLLER_STATS_URL}`);
  }

  const requestOptions = {
    method: "PUT",
    // eslint-disable-next-line max-len
    headers: {"authorization": `Bearer ${accessToken}`, "Content-Type": "application/json"},
    body: JSON.stringify({description: updatedDescription}),
  };
  const response = await fetch(`https://www.strava.com/api/v3/activities/${activityId}`, requestOptions);
  if (response.ok) {
    logger.info("Updated description", activityId);
  } else if (response.status === 429 || response.status >= 500) {
    throw new Error(`Strava returned ${response.status} updating activity ${activityId}`);
  } else {
    // Retrying won't help, e.g. the user didn't grant write access.
    logger.warn(`Could not update description for ${activityId}: ${response.status}`);
  }
};

/**
 * Webhooks - the GET method must respond to an initial request to create
 * the subscription. See: https://developers.strava.com/docs/webhooks/
 *
 * I ran creation request from the command line after deploying the GET portion
 *
 */
exports.stravaWebhookv2 = onRequest(async (request, response) => {
  if (request.method === "POST") {
    const event = parseWebhookEvent(request.body);
    if (!event) {
      return response.status(400).send("Invalid event");
    }
    logger.info("Received webhook event", event);
    try {
      // Strava wants a 200 within two seconds and gives up after three attempts,
      // so just save the event here. processStravaEvent does the work.
      const eventId = [event.object_type, event.object_id, event.aspect_type, event.event_time].join("-");
      await db.collection("webhook_events").doc(eventId).set(event);
      response.status(200).send("Event received.");
    } catch (error) {
      logger.error("Could not save webhook event:", error);
      response.status(500).send("Could not save event");
    }
  } else if (request.method === "GET") {
    const VERIFY_TOKEN = "STROLLER-STATS";
    const mode = request.query["hub.mode"];
    const token = request.query["hub.verify_token"];
    const challenge = request.query["hub.challenge"];

    if (mode && token) {
      if (mode === "subscribe" && token === VERIFY_TOKEN) {
        logger.info("Webhook verified");
        response.status(200).json({"hub.challenge": challenge});
      } else {
        response.sendStatus(403);
      }
    } else {
      response.sendStatus(403);
    }
  }
});

/**
 * Validates a webhook body and keeps only the fields we use. The endpoint is
 * public, so nothing in an event can be trusted beyond "go check with Strava".
 * @param {object} body
 * @return {object|null}
 */
const parseWebhookEvent = (body) => {
  const {object_type, object_id, aspect_type, owner_id, event_time} = body || {};
  if (!["activity", "athlete"].includes(object_type) ||
    !["create", "update", "delete"].includes(aspect_type) ||
    ![object_id, owner_id, event_time].every((value) => Number.isSafeInteger(value) && value > 0)) {
    return null;
  }
  return {object_type, object_id, aspect_type, owner_id, event_time};
};

const removeStoredActivity = async (userId, activityId) => {
  const ref = db.collection("activities").doc(activityId.toString());
  const doc = await ref.get();
  // The owner check stops a forged event from removing someone else's activity.
  if (!doc.exists || doc.get("user_id") !== userId) return;
  await ref.delete();
  logger.info("Removed activity", activityId);
};

/**
 * Makes our copy of an activity match Strava's. Used for every event type, so
 * it's safe to run repeatedly and in any order.
 * @param {number} userId
 * @param {number} activityId
 */
const syncActivity = async (userId, activityId) => {
  const userDoc = await getUser(userId);
  if (!userDoc) {
    logger.info("Ignoring event for unknown user", userId);
    return;
  }
  const accessToken = await refreshAccessToken(userDoc);
  const isKilometersUser = await getIsKilometersUser(userId);
  const activity = await getActivity(accessToken, activityId, isKilometersUser);
  if (!activity) {
    await removeStoredActivity(userId, activityId);
    return;
  }
  if (activity.user_id !== userId) {
    logger.warn(`Ignoring event: activity ${activityId} does not belong to ${userId}`);
    return;
  }
  const isStored = await addActivityToDB(activity);
  if (!isStored) {
    // Hashtag removed, or changed to a sport we don't count.
    await removeStoredActivity(userId, activityId);
  }
  if (activity.is_stroller || activity.is_pack) {
    await updateDescription(activity, accessToken);
  }
};

// Allow time for a parallel event to save a rotated token before giving up.
const INVALID_TOKEN_RETRY_MS = 10 * 60 * 1000;

const processWebhookEvent = async (event, receivedAt) => {
  if (event.object_type === "athlete") {
    // Sent when a user disconnects the app. Their data is left as is.
    logger.info("Athlete event", event.owner_id);
    return;
  }
  try {
    await syncActivity(event.owner_id, event.object_id);
  } catch (error) {
    if (error.isInvalidRefreshToken && Date.now() - receivedAt > INVALID_TOKEN_RETRY_MS) {
      logger.warn(`User ${event.owner_id} needs to reconnect Strava; dropping event for ${event.object_id}`);
      return;
    }
    throw error;
  }
};

// Throwing makes Cloud Functions retry with backoff for up to 24 hours. Events
// are deleted once handled, so anything left in webhook_events is stuck.
exports.processStravaEvent = onDocumentCreated({document: "webhook_events/{eventId}", retry: true}, async ({data: snapshot}) => {
  await processWebhookEvent(snapshot.data(), snapshot.createTime.toMillis());
  await snapshot.ref.delete();
});

/**
 *
 * @param {*} meters
 * @param {*} isKilometersUser
 * @return {number} units in miles or kilometers per user preference
 */
const getDistance = (meters, isKilometersUser = false) =>{
  if (isKilometersUser) {
    return meters / 1000;
  }
  return meters * 0.000621371192;
};

const getMeters = (distance, isKilometersUser = false) => {
  if (isKilometersUser) {
    return distance * 1000;
  }
  return distance * 1609.344;
};

const getUser = async (userId) => {
  return db.collection("users")
      .where("user_id", "==", Number(userId))
      .limit(1)
      .get()
      .then((data) => {
        return data.docs[0];
      });
};

const getUserName = async (userId) => {
  return db.collection("users")
      .where("user_id", "==", Number(userId))
      .limit(1)
      .get()
      .then((data) => {
        return data.docs[0].get("first_name");
      });
};

const getIsKilometersUser = async (userId) => {
  try {
    const userDoc = await db.collection("users")
        .where("user_id", "==", Number(userId))
        .where("opted_in_kilometers", "==", true)
        .limit(1)
        .get();

    if (userDoc.empty) {
      return false;
    } else {
      return true;
    }
  } catch (error) {
    logger.info("Error checking kilometers opt-in status:", error);
    return false;
  }
};

const getUserSettings = async (userId) => {
  const doc = await getUser(userId);
  // Only return non-sensitive fields; the full doc includes Strava tokens.
  const data = doc.data();
  return {
    opted_in_leaderboard: data.opted_in_leaderboard,
    opted_in_kilometers: data.opted_in_kilometers,
  };
};

// Allowlist so callers can't overwrite tokens or other fields on the user doc.
const UPDATABLE_USER_FIELDS = ["opted_in_leaderboard", "opted_in_kilometers"];

const pickUserSettings = (body) => {
  const userData = {};
  for (const field of UPDATABLE_USER_FIELDS) {
    if (typeof body[field] === "boolean") {
      userData[field] = body[field];
    }
  }
  return userData;
};

app.get("/me", requireAuth, async (request, res) => {
  try {
    res.status(200).send(JSON.stringify(await getUserSettings(request.userId)));
  } catch (error) {
    logger.error("Error fetching user settings:", error);
    res.status(500).send({error: "Could not load user"});
  }
});

app.post("/me/settings", requireAuth, async (request, res) => {
  const userData = pickUserSettings(request.body);
  if (Object.keys(userData).length === 0) {
    return res.status(400).send({error: "No updatable fields provided"});
  }
  try {
    await db.collection("users").doc(request.userId).update(userData);
    res.status(200).send({"updated_user": request.userId});
  } catch (error) {
    logger.error("Error updating user settings:", error);
    res.status(500).send({error: "Could not update user"});
  }
});

const getAnnualActivityData = async (userId, year) => {
  const currYear = year || new Date().getFullYear().toString();
  let nextYear = Number(currYear) + 1;
  nextYear = nextYear.toString();

  const data = {
    "total_walk_distance": 0,
    "total_run_distance": 0,
    "average_run_speed": null,
    "average_walk_speed": null,
    "first_name": "",
    "distance_unit": "Mile",
    "total_pack_distance": 0,
  };
  let walkTime = 0;
  let runTime = 0;

  // populate user
  const name = await getUserName(userId);
  const isKilometersUser = await getIsKilometersUser(userId);
  data["first_name"] = name;
  data["distance_unit"] = isKilometersUser ? "kilometer" : "mile";

  // retrieve activities
  const snapshot = await admin.firestore().collection("activities")
      .where("user_id", "==", Number(userId))
      .where("is_stroller", "==", true)
      .where("start_date", ">", currYear)
      .where("start_date", "<", nextYear)
      .get();

  // Retrieve pack activities (all sport types combined)
  const packSnapshot = await admin.firestore().collection("activities")
      .where("user_id", "==", Number(userId))
      .where("is_pack", "==", true)
      .where("start_date", ">", currYear)
      .where("start_date", "<", nextYear)
      .get();

  if (packSnapshot.size > 0) {
    packSnapshot.forEach((doc) => {
      const dbData = doc.data();
      data["total_pack_distance"] += getDistance(dbData.distance, isKilometersUser);
    });
  }

  // populate annual distance data
  snapshot.forEach((doc) => {
    const dbData = doc.data();
    if (RUN_TYPES.includes(dbData.sport_type)) {
      data["total_run_distance"] += getDistance(dbData.distance, isKilometersUser);
      // run_time_seconds = distance (meters) / average_speed (m/s)
      runTime += dbData.distance / dbData.average_speed;
    } else if (dbData.sport_type === "Walk") {
      data["total_walk_distance"] += getDistance(dbData.distance, isKilometersUser);
      walkTime += dbData.distance / dbData.average_speed;
    }
  });

  // populate speeds
  const minsPerUnitRun = Math.floor((runTime / data["total_run_distance"]) / 60);
  const secsPerUnitRun = Math.floor((runTime / data["total_run_distance"]) % 60);
  const minsPerUnitWalk = Math.floor((walkTime / data["total_walk_distance"]) / 60);
  const secsPerUnitWalk = Math.floor((walkTime / data["total_walk_distance"]) % 60);

  data["average_run_speed"] = runTime > 0 ? minsPerUnitRun + ":" + secsPerUnitRun.toString().padStart(2, "0") : null;
  data["average_walk_speed"] = walkTime > 0 ? minsPerUnitWalk + ":" + secsPerUnitWalk.toString().padStart(2, "0"): null;

  return data;
};

app.get("/me/activity-data/:year", requireAuth, async (request, res) => {
  try {
    res.status(200).send(JSON.stringify(await getAnnualActivityData(request.userId, request.params.year)));
  } catch (error) {
    logger.error("Error fetching annual activity data:", error);
    res.status(500).send({error: "Could not load activity data"});
  }
});

const getMonthlyActivityData = async (userId) => {
  const snapshot = await admin.firestore().collection("activities").where("user_id", "==", Number(userId)).where("is_stroller", "==", true).get();
  const monthlyData = [];
  snapshot.forEach((doc) => {
    const data = doc.data();
    const startDate = new Date(data.start_date);
    const month = startDate.getMonth() + 1;
    const year = startDate.getFullYear();
    const monthIdentifier = `${year}-${month}`;
    const existingObject = monthlyData.find((obj) => obj.month === monthIdentifier);
    if (existingObject) {
      // Collapse all run types into run_distance; everything else is a walk.
      const key = RUN_TYPES.includes(data.sport_type) ? "run_distance" : "walk_distance";
      existingObject[key] += data.distance;
    } else {
      let newObject ={};
      if (RUN_TYPES.includes(data.sport_type)) {
        newObject = {month: monthIdentifier, run_distance: data.distance, walk_distance: 0};
      } else {
        newObject = {month: monthIdentifier, run_distance: 0, walk_distance: data.distance};
      }
      monthlyData.push(newObject);
    }
  });
  return monthlyData;
};

app.get("/me/monthly-activities", requireAuth, async (request, res) => {
  try {
    res.status(200).send(JSON.stringify(await getMonthlyActivityData(request.userId)));
  } catch (error) {
    logger.error("Error fetching monthly activity data:", error);
    res.status(500).send({error: "Could not load monthly data"});
  }
});

const ROLLUP_START_YEAR = 2023;
// Rank needs every user's activities for the year; cache per warm instance so
// each Roll Up view doesn't re-read the whole year.
const YEAR_ACTIVITIES_TTL_MS = 60 * 60 * 1000;
const yearActivitiesCache = new Map();

const getYearActivities = async (year) => {
  const cached = yearActivitiesCache.get(year);
  if (cached && Date.now() - cached.fetchedAt < YEAR_ACTIVITIES_TTL_MS) {
    return cached.activities;
  }
  const snapshot = await db.collection("activities")
      .where("start_date", ">=", `${year}`)
      .where("start_date", "<", `${year + 1}`)
      .get();
  const activities = snapshot.docs.map((doc) => {
    const data = doc.data();
    return {
      user_id: data.user_id,
      distance: data.distance,
      is_stroller: data.is_stroller,
      sport_type: data.sport_type,
    };
  });
  yearActivitiesCache.set(year, {activities, fetchedAt: Date.now()});
  return activities;
};

const getUserActivitiesForYear = async (userId, year, flag) => {
  const snapshot = await db.collection("activities")
      .where("user_id", "==", userId)
      .where(flag, "==", true)
      .where("start_date", ">=", `${year}`)
      .where("start_date", "<", `${year + 1}`)
      .get();
  return snapshot.docs.map((doc) => doc.data());
};

app.get("/me/rollup/:year", requireAuth, async (request, res) => {
  const year = Number(request.params.year);
  if (!Number.isInteger(year) || year < ROLLUP_START_YEAR || year > new Date().getFullYear()) {
    return res.status(400).send({error: "Invalid year"});
  }
  try {
    const userId = Number(request.userId);
    const [userDoc, strollerActivities, packActivities] = await Promise.all([
      getUser(userId),
      getUserActivitiesForYear(userId, year, "is_stroller"),
      getUserActivitiesForYear(userId, year, "is_pack"),
    ]);
    const user = userDoc.data();

    let leaderboardUserIds = null;
    let yearActivities = [];
    if (user.opted_in_leaderboard) {
      const [optedInSnap, activities] = await Promise.all([
        db.collection("users").where("opted_in_leaderboard", "==", true).get(),
        getYearActivities(year),
      ]);
      leaderboardUserIds = new Set(optedInSnap.docs.map((doc) => doc.data().user_id));
      yearActivities = activities;
    }

    res.status(200).send({
      year,
      first_name: user.first_name,
      distance_unit: user.opted_in_kilometers ? "kilometer" : "mile",
      ...computeRollup({
        activities: [...strollerActivities, ...packActivities],
        yearActivities,
        leaderboardUserIds,
        userId,
      }),
    });
  } catch (error) {
    logger.error("Error building roll up:", error);
    res.status(500).send({error: "Could not load roll up"});
  }
});

// Exchanges a Strava OAuth code server-side so Strava tokens never reach the
// browser, then returns a Firebase custom token keyed to the athlete id.
app.post("/auth/strava", async (request, res) => {
  const {code, scope} = request.body;
  if (!code) {
    return res.status(400).send({error: "Missing code"});
  }
  try {
    const tokenResp = await getAccessToken(code, "authorization_code");
    if (!tokenResp.athlete) {
      logger.info("Strava code exchange failed:", tokenResp.message);
      return res.status(401).send({error: "Strava authorization failed"});
    }
    const userId = tokenResp.athlete.id;
    await db.collection("users").doc(userId.toString()).set({
      user_id: userId,
      access_token: tokenResp.access_token,
      refresh_token: tokenResp.refresh_token,
      scopes: scope,
      expires_at: tokenResp.expires_at,
      first_name: tokenResp.athlete.firstname,
    }, {merge: true});
    logger.info("Signed in user", userId);

    const customToken = await getAuth().createCustomToken(userId.toString());
    res.status(200).send({customToken});
  } catch (error) {
    logger.error("Error signing in with Strava:", error);
    res.status(500).send({error: "Sign-in failed"});
  }
});

const getPrevMonthIdentifier = () => {
  const currDate = new Date().toLocaleDateString("en-US", {timeZone: "America/Los_Angeles"});
  // eslint-disable-next-line no-unused-vars
  const [currentMonth, _, currentYear] = currDate.split("/");
  let previousMonth;
  let previousYear;

  // Handle the case where the current month is January (1)
  if (Number(currentMonth) === 1) {
    previousYear = currentYear - 1; // Subtract 1 from the current year
    previousMonth = 12; // Set the previous month to December (12)
  } else {
    previousYear = currentYear; // Keep the current year
    previousMonth = currentMonth - 1; // Subtract 1 from the current month
  }

  // Return the previous month and year as a string in the format "YYYY-MM"
  return previousYear + "-" + previousMonth;
};


app.get("/leaderboard", async (request, response) => {
  // Verify current opt-ins again to account for opted in then opted out
  const optedInSnap = await db.collection("users").where("opted_in_leaderboard", "==", true).get();
  const optedInUserIds = [];
  optedInSnap.forEach((doc) => {
    const user = doc.data();
    optedInUserIds.push(user.user_id);
  });

  const currDate = new Date().toLocaleDateString("en-US", {timeZone: "America/Los_Angeles"});
  // eslint-disable-next-line no-unused-vars
  const [currMonth, _, year] = currDate.split("/");
  const currMonthIdentifier = `${year}-${currMonth}`;
  logger.info("Found curr month:", currMonthIdentifier);
  const lastMonthIdentifier = getPrevMonthIdentifier();
  logger.info("Found last month:", lastMonthIdentifier);


  const currMonthData = [];
  const lastMonthData = [];
  const currSnapshot = await db.collection("leaderboard")
      .doc(currMonthIdentifier)
      .collection("monthly-data")
      .get();
  currSnapshot.forEach((doc) => {
    const userMonthlyData = doc.data();
    if (optedInUserIds.includes(userMonthlyData.user_id)) {
      currMonthData.push(userMonthlyData);
    }
  });
  const snapshot = await db.collection("leaderboard")
      .doc(lastMonthIdentifier)
      .collection("monthly-data")
      .get();
  snapshot.forEach((doc) => {
    const userMonthlyData = doc.data();
    if (optedInUserIds.includes(userMonthlyData.user_id)) {
      lastMonthData.push(userMonthlyData);
    }
  });
  response.status(200).send(JSON.stringify({currMonthData, lastMonthData}));
});

app.get("/hall-of-fame", async (req, res) => {
  try {
    // 1️⃣ Get all leaderboard-eligible users
    const optInSnap = await db
        .collection("users")
        .where("opted_in_leaderboard", "==", true)
        .get();
    const optInUsers = optInSnap.docs.map((d) => d.data());
    const optInUserIds = new Set(optInUsers.map((u) => u.user_id));

    if (optInUserIds.size === 0) {
      return res.status(200).send({message: "No leaderboard participants found."});
    }

    // 2️⃣ Longest stroller RUN and WALK (top 5)
    const runSnap = await db
        .collection("activities")
        .where("is_stroller", "==", true)
        .where("sport_type", "in", RUN_TYPES)
        .orderBy("distance", "desc")
        .limit(20) // get extra in case some are not opted-in
        .get();

    const walkSnap = await db
        .collection("activities")
        .where("is_stroller", "==", true)
        .where("sport_type", "==", "Walk")
        .orderBy("distance", "desc")
        .limit(20)
        .get();

    const topRunsEver = runSnap.docs
        .map((d) => d.data())
        .filter((a) => optInUserIds.has(a.user_id))
        .slice(0, 5);

    const topWalksEver = walkSnap.docs
        .map((d) => d.data())
        .filter((a) => optInUserIds.has(a.user_id))
        .slice(0, 5);

    // 3️⃣ Lifetime and this year totals
    const now = new Date();
    const currentYear = now.getFullYear();
    const activitiesSnap = await db.collection("activities").where("is_stroller", "==", true).get();

    const runTotals = {};
    const walkTotals = {};
    const runTotalsThisYear = {};
    const walkTotalsThisYear = {};

    activitiesSnap.forEach((doc) => {
      const data = doc.data();
      if (!optInUserIds.has(data.user_id)) return;

      const year = new Date(data.start_date).getFullYear();
      if (RUN_TYPES.includes(data.sport_type)) {
        runTotals[data.user_id] = (runTotals[data.user_id] || 0) + data.distance;
        if (year === currentYear) runTotalsThisYear[data.user_id] = (runTotalsThisYear[data.user_id] || 0) + data.distance;
      } else if (data.sport_type === "Walk") {
        walkTotals[data.user_id] = (walkTotals[data.user_id] || 0) + data.distance;
        if (year === currentYear) walkTotalsThisYear[data.user_id] = (walkTotalsThisYear[data.user_id] || 0) + data.distance;
      }
    });

    const getTopTotals = (totals) =>
      Object.entries(totals)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
          .map(([user_id, total_distance]) => ({user_id: Number(user_id), total_distance}));

    const topLifetimeRuns = getTopTotals(runTotals);
    const topLifetimeWalks = getTopTotals(walkTotals);
    const topThisYearRuns = getTopTotals(runTotalsThisYear);
    const topThisYearWalks = getTopTotals(walkTotalsThisYear);

    // 4️⃣ Attach first names
    const allUserIds = [
      ...topRunsEver.map((a) => a.user_id),
      ...topWalksEver.map((a) => a.user_id),
      ...topLifetimeRuns.map((u) => u.user_id),
      ...topLifetimeWalks.map((u) => u.user_id),
      ...topThisYearRuns.map((u) => u.user_id),
      ...topThisYearWalks.map((u) => u.user_id),
    ].filter(Boolean);

    const usersSnap = await db.collection("users").where("user_id", "in", allUserIds).get();
    const userMap = {};
    usersSnap.forEach((doc) => {
      const u = doc.data();
      userMap[u.user_id] = u.first_name;
    });

    const attachName = (obj) => ({
      ...obj,
      first_name: userMap[obj.user_id] || "Unknown",
    });

    // 5️⃣ Respond
    res.status(200).send({
      top_runs_ever: topRunsEver.map(attachName),
      top_walks_ever: topWalksEver.map(attachName),
      lifetime_totals: {
        runs: topLifetimeRuns.map(attachName),
        walks: topLifetimeWalks.map(attachName),
      },
      this_year_totals: {
        runs: topThisYearRuns.map(attachName),
        walks: topThisYearWalks.map(attachName),
      },
    });
  } catch (err) {
    console.error("Error generating Hall of Fame:", err);
    res.status(500).send({error: err.message});
  }
});


exports.app = onRequest(app);
exports.writeMonthlyData= onSchedule({
  schedule: "every 60 minutes from 7:00 to 20:00",
  timeZone: "America/Los_Angeles",
}, async () => {
  try {
    await writeMonthlyData(db);
    logger.info("Executed monthly data write");
  } catch (error) {
    logger.error("Error in monthly data write:", error);
  }
});

// Export for testing
exports.parseWebhookEvent = parseWebhookEvent;
exports.processWebhookEvent = processWebhookEvent;
exports.isAlreadyProcessed = isAlreadyProcessed;
exports.db = db;
exports.retrieveMonthlyStrollerDistance = retrieveMonthlyStrollerDistance;
