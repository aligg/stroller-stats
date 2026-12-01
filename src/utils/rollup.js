import { closestRoute } from "./distanceRoutes";
import { getDistance } from "./getDistance";

export { defaultRollUpYear, isRollUpSeason } from "./rollupSeason";

const MARATHON_METERS = 42195;
const TRACK_LAP_METERS = 400;

export const formatDistance = (meters, isKilometers, maxDigits = 1) =>
    getDistance(meters, isKilometers).toLocaleString("en-US", { maximumFractionDigits: maxDigits });

// speed is meters/second; returns e.g. "9:45 /mi", or null without a speed.
export const formatPace = (speed, isKilometers) => {
    if (!speed) {
        return null;
    }
    const unitMeters = isKilometers ? 1000 : 1609.344;
    const totalSeconds = Math.round(unitMeters / speed);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = String(totalSeconds % 60).padStart(2, "0");
    return `${minutes}:${seconds} /${isKilometers ? "km" : "mi"}`;
};

export const monthName = (month) =>
    new Date(Date.UTC(2000, month - 1, 1)).toLocaleString("en-US", { month: "long", timeZone: "UTC" });

const seasonForMonth = (month) => {
    if (month === 12 || month <= 2) return "winter";
    if (month <= 5) return "spring";
    if (month <= 8) return "summer";
    return "fall";
};

export const distanceComparison = (meters) => {
    const marathons = meters / MARATHON_METERS;
    if (marathons >= 2) {
        return `That's ${marathons.toFixed(1)} marathons with the stroller.`;
    }
    const laps = Math.round(meters / TRACK_LAP_METERS);
    return `That's ${laps.toLocaleString("en-US")} laps around a track 🏟️`;
};

// Older responses have no category; their rank was run-focused copy anyway.
export const rankGroup = (category) => (category === "walk" ? "stroller walkers" : "stroller runners");

export const rankLine = (rank, participants, category) => {
    if (rank === 1) return "👑 Main character behavior";
    if (rank <= 3) return "🏆 Podium energy";
    const percentile = Math.ceil((rank / participants) * 100);
    if (percentile <= 50) return `That's the top ${percentile}% of ${rankGroup(category)}. Nice work.`;
    return "Every little bit counts 💙";
};

export const routeLine = (meters, unit) => {
    const route = closestRoute(meters);
    if (!route) {
        return `Every ${unit} counts 💙`;
    }
    const comparison = route.farther ? "farther than" : "about";
    return `Combined, that's ${comparison} the distance from ${route.from} to ${route.to} as the crow flies 🗺️`;
};

// Strip #strollerstats-style tags so the title reads like the user wrote it.
export const cleanTitle = (title) =>
    (title || "").replace(/#\w+(\([\d.]+\))?/g, "").replace(/\s+/g, " ").trim();

const sportLabel = (sportType) => (sportType === "Walk" ? "walk" : "run");

export const shareText = (data) => {
    const isKm = data.distance_unit === "kilometer";
    const { stroller, pack } = data;
    const total = stroller.total_distance > 0
        ? `${formatDistance(stroller.total_distance, isKm)} stroller ${data.distance_unit}s`
        : `${formatDistance(pack.total_distance, isKm)} carrier ${data.distance_unit}s`;
    return `My ${data.year} stroller roll up: ${total} this year 📊 See yours at strollerstats.com/rollup`;
};

/**
 * Story slides for a Roll Up response. Returns [] when there's nothing to show.
 * The share card is always the last slide ({ key: "share" }).
 */
export const buildSlides = (data) => {
    const { stroller, pack, leaderboard, year } = data;
    const unit = data.distance_unit;
    const isKm = unit === "kilometer";
    const hasStroller = stroller.total_distance > 0;
    if (!hasStroller && !pack) {
        return [];
    }

    const slides = [{
        key: "intro",
        emoji: "🐣",
        eyebrow: `STROLLER ROLL UP ${year}`,
        headline: `Hey ${data.first_name} 👋 you've been on a roll!`,
        sub: `Let's look back at your ${year} ${hasStroller ? "stroller" : "carrier"} ${unit}s.`,
    }];

    if (hasStroller) {
        slides.push({
            key: "total",
            eyebrow: "TOTAL DISTANCE",
            big: formatDistance(stroller.total_distance, isKm),
            headline: `stroller ${unit}s this year`,
            sub: distanceComparison(stroller.total_distance),
        });
        slides.push({
            key: "split",
            eyebrow: "RUN VS WALK",
            headline: `${stroller.run_count} stroller runs + ${stroller.walk_count} stroller walks`,
            sub: `${formatDistance(stroller.run_distance, isKm)} ${unit}s running, ${formatDistance(stroller.walk_distance, isKm)} ${unit}s walking. ${routeLine(stroller.total_distance, unit)}`,
        });
        const { longest } = stroller;
        const title = cleanTitle(longest.title);
        slides.push({
            key: "longest",
            eyebrow: "LONGEST PUSH",
            big: formatDistance(longest.distance, isKm),
            headline: `${unit}s on ${new Date(longest.start_date).toLocaleDateString("en-US", { month: "long", day: "numeric" })}`,
            sub: `${title ? `"${title}"` : "That"} was your longest ${sportLabel(longest.sport_type)} with the stroller. Smashed it.`,
        });
        const { busiest_month: busiest } = stroller;
        slides.push({
            key: "busiest",
            eyebrow: "BUSIEST MONTH",
            headline: `${monthName(busiest.month)} was your month.`,
            sub: `${formatDistance(busiest.distance, isKm)} ${unit}s for a strong stroller ${seasonForMonth(busiest.month)} 💪`,
        });
    }

    if (pack) {
        slides.push({
            key: "pack",
            eyebrow: `CARRIER ${unit.toUpperCase()}S`,
            big: formatDistance(pack.total_distance, isKm),
            headline: `${unit}s with baby in the carrier`,
            sub: "Getting after that trail time eh? 🌲🧘‍♀️",
        });
    }

    if (leaderboard.opted_in && leaderboard.rank) {
        slides.push({
            key: "rank",
            eyebrow: `${year} LEADERBOARD RANK`,
            big: `#${leaderboard.rank}`,
            headline: `out of ${leaderboard.participants} ${rankGroup(leaderboard.category)} in ${year}`,
            sub: rankLine(leaderboard.rank, leaderboard.participants, leaderboard.category),
        });
    } else if (!leaderboard.opted_in) {
        slides.push({
            key: "rank-nudge",
            eyebrow: "LEADERBOARD",
            emoji: "👀",
            headline: "Curious where you rank?",
            sub: "Opt in to the leaderboard in settings and next year you'll find out.",
            link: { href: "/settings", label: "Go to settings" },
        });
    }

    slides.push({ key: "share" });
    return slides;
};
