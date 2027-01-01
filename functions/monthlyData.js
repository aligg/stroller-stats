/* eslint-disable max-len */
const functions = require("firebase-functions");

// Keep in sync with RUN_TYPES in index.js.
const RUN_TYPES = ["Run", "TrailRun"];

// How many days into a new month we keep recomputing the previous one, so runs
// uploaded after the last job of the month (or synced late) still count.
const PREVIOUS_MONTH_GRACE_DAYS = 3;

/**
 * Lists the months (as UTC month starts) whose leaderboards need recomputing.
 * @param {Date} now
 * @return {Array<Date>}
 */
const getMonthsToUpdate = (now) => {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const months = [new Date(Date.UTC(year, month, 1))];
  if (now.getUTCDate() <= PREVIOUS_MONTH_GRACE_DAYS) {
    months.push(new Date(Date.UTC(year, month - 1, 1)));
  }
  return months;
};

const getActivityDataForMonth = async (userId, firstName, monthStart, db) => {
  const startOfMonth = monthStart.toISOString();
  const startOfNextMonth = new Date(Date.UTC(monthStart.getUTCFullYear(),
      monthStart.getUTCMonth() + 1, 1)).toISOString();
  const activities = await db.collection("activities")
      .where("user_id", "==", Number(userId))
      .where("start_date", ">=", startOfMonth)
      .where("start_date", "<", startOfNextMonth)
      .where("is_stroller", "==", true)
      .get();
  const monthlyData = {run_distance: 0, walk_distance: 0, first_name: firstName, user_id: userId};
  activities.forEach((doc) => {
    const data = doc.data();
    // Collapse all run types into run_distance; everything else is a walk.
    const key = RUN_TYPES.includes(data.sport_type) ? "run_distance" : "walk_distance";
    monthlyData[key] += data.distance;
  });
  return monthlyData;
};

const getOptedInUsers = async (db) => {
  const snapshot = await db.collection("users").where("opted_in_leaderboard", "==", true).get();
  functions.logger.info("Opted in users size", snapshot.size);
  const optedInUsers = [];
  snapshot.forEach((doc) => {
    const user = doc.data();
    optedInUsers.push([user.user_id, user.first_name]);
  });
  return optedInUsers;
};

const updateLeaderboardData = async (userId, data, monthStart, db) => {
  const monthIdentifier = `${monthStart.getUTCFullYear()}-${monthStart.getUTCMonth() + 1}`;
  await db.collection("leaderboard").doc(monthIdentifier)
      .collection("monthly-data").doc(userId.toString()).set(data, {merge: true});
};

const writeMonthlyData = async (db, now = new Date()) => {
  const users = await getOptedInUsers(db);

  for (const monthStart of getMonthsToUpdate(now)) {
    // allSettled so one user's failure doesn't stop everyone else's update.
    const results = await Promise.allSettled(users.map(async ([userId, firstName]) => {
      const data = await getActivityDataForMonth(userId, firstName, monthStart, db);
      await updateLeaderboardData(userId, data, monthStart, db);
    }));
    const failures = results.filter((result) => result.status === "rejected");
    failures.forEach((failure) => functions.logger.error("Leaderboard update failed:", failure.reason));
    functions.logger.info(`Updated ${users.length - failures.length} of ${users.length} users for month starting ${monthStart.toISOString()}`);
  }
};

exports.writeMonthlyData = writeMonthlyData;
exports.getActivityDataForMonth = getActivityDataForMonth;
