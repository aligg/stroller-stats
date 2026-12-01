import {
    buildSlides,
    cleanTitle,
    defaultRollUpYear,
    isRollUpSeason,
    distanceComparison,
    formatPace,
    rankLine,
    shareText,
} from "../../utils/rollup";

const baseData = {
    year: 2026,
    first_name: "Ali",
    distance_unit: "mile",
    stroller: {
        total_distance: 160934.4, // 100 miles
        run_distance: 120700.8,
        walk_distance: 40233.6,
        activity_count: 30,
        run_count: 20,
        walk_count: 10,
        longest: { distance: 21097, sport_type: "Run", start_date: "2026-04-06T15:00:00Z", title: "Half! #strollerstats" },
        busiest_month: { month: 7, distance: 32186.88 },
    },
    pack: null,
    leaderboard: { opted_in: true, category: "run", rank: 3, participants: 87 },
};

const keys = (slides) => slides.map((s) => s.key);

describe("defaultRollUpYear", () => {
    test("uses the current year outside January", () => {
        expect(defaultRollUpYear(new Date(2026, 11, 1))).toBe(2026);
    });
    test("uses last year in January", () => {
        expect(defaultRollUpYear(new Date(2027, 0, 15))).toBe(2026);
    });
});

describe("isRollUpSeason", () => {
    test("runs from Nov 30 through Jan 7", () => {
        expect(isRollUpSeason(new Date(2026, 10, 29))).toBe(false);
        expect(isRollUpSeason(new Date(2026, 10, 30))).toBe(true);
        expect(isRollUpSeason(new Date(2026, 11, 15))).toBe(true);
        expect(isRollUpSeason(new Date(2027, 0, 7, 23, 59))).toBe(true);
        expect(isRollUpSeason(new Date(2027, 0, 8))).toBe(false);
        expect(isRollUpSeason(new Date(2027, 5, 1))).toBe(false);
    });
});

describe("copy helpers", () => {
    test("compares big totals to marathons", () => {
        // 150 miles
        expect(distanceComparison(241401.6)).toBe("That's 5.7 marathons with the stroller.");
        expect(distanceComparison(160934.4)).toBe("That's 3.8 marathons with the stroller.");
    });
    test("compares small totals to track laps", () => {
        expect(distanceComparison(10000)).toBe("That's 25 laps around a track 🏟️");
    });
    test("formats pace per mile or km", () => {
        // 2.75 m/s
        expect(formatPace(2.75, false)).toBe("9:45 /mi");
        expect(formatPace(2.75, true)).toBe("6:04 /km");
        expect(formatPace(null, false)).toBeNull();
    });
    test("rank lines by placement", () => {
        expect(rankLine(1, 87)).toMatch("Main character");
        expect(rankLine(3, 87)).toMatch("Podium");
        expect(rankLine(10, 87)).toBe("That's the top 12% of stroller runners. Nice work.");
        expect(rankLine(80, 87)).toMatch("Every little bit counts");
        expect(rankLine(10, 87, "walk")).toBe("That's the top 12% of stroller walkers. Nice work.");
    });
    test("cleanTitle strips hashtags including partial distances", () => {
        expect(cleanTitle("Sunday run #strollerstats(2.5) #packmiles")).toBe("Sunday run");
        expect(cleanTitle(null)).toBe("");
    });
    test("share text includes the total and the site", () => {
        expect(shareText(baseData)).toBe("My 2026 stroller roll up: 100 stroller miles this year 📊 See yours at strollerstats.com/rollup");
    });
    test("share text falls back to carrier miles for pack-only users", () => {
        const data = { ...baseData, stroller: { ...baseData.stroller, total_distance: 0 }, pack: { total_distance: 8046.72, activity_count: 2 } };
        expect(shareText(data)).toBe("My 2026 stroller roll up: 5 carrier miles this year 📊 See yours at strollerstats.com/rollup");
    });
});

describe("buildSlides", () => {
    test("full story for an opted-in stroller user", () => {
        expect(keys(buildSlides(baseData))).toEqual(["intro", "total", "split", "longest", "busiest", "rank", "share"]);
    });

    test("intro mentions the user's units", () => {
        expect(buildSlides(baseData)[0].sub).toBe("Let's look back at your 2026 stroller miles.");
        expect(buildSlides({ ...baseData, distance_unit: "kilometer" })[0].sub).toBe("Let's look back at your 2026 stroller kilometers.");
    });

    test("uses kilometers when the user prefers them", () => {
        const slides = buildSlides({ ...baseData, distance_unit: "kilometer" });
        expect(slides.find((s) => s.key === "total").big).toBe("160.9");
        expect(slides.find((s) => s.key === "total").headline).toBe("stroller kilometers this year");
    });

    test("rank slide says which year it covers", () => {
        const rank = buildSlides(baseData).find((s) => s.key === "rank");
        expect(rank.eyebrow).toBe("2026 LEADERBOARD RANK");
        expect(rank.headline).toBe("out of 87 stroller runners in 2026");
        const walkRank = buildSlides({ ...baseData, leaderboard: { opted_in: true, category: "walk", rank: 2, participants: 40 } })
            .find((s) => s.key === "rank");
        expect(walkRank.headline).toBe("out of 40 stroller walkers in 2026");
    });

    test("adds a pack slide when there are pack miles", () => {
        const slides = buildSlides({ ...baseData, pack: { total_distance: 8046.72, activity_count: 2 } });
        expect(keys(slides)).toContain("pack");
    });

    test("nudges users who aren't on the leaderboard", () => {
        const slides = buildSlides({ ...baseData, leaderboard: { opted_in: false, rank: null, participants: null } });
        expect(keys(slides)).toContain("rank-nudge");
        expect(keys(slides)).not.toContain("rank");
    });

    test("skips rank for opted-in users with no rank", () => {
        const slides = buildSlides({ ...baseData, leaderboard: { opted_in: true, rank: null, participants: 5 } });
        expect(keys(slides)).not.toContain("rank");
        expect(keys(slides)).not.toContain("rank-nudge");
    });

    test("pack-only users get intro, pack, and share", () => {
        const slides = buildSlides({
            ...baseData,
            stroller: { ...baseData.stroller, total_distance: 0 },
            pack: { total_distance: 8046.72, activity_count: 2 },
            leaderboard: { opted_in: true, rank: null, participants: 5 },
        });
        expect(keys(slides)).toEqual(["intro", "pack", "share"]);
    });

    test("returns no slides when there's nothing to show", () => {
        expect(buildSlides({ ...baseData, stroller: { ...baseData.stroller, total_distance: 0 }, pack: null })).toEqual([]);
    });

    test("longest slide reads well when the title is only hashtags", () => {
        const stroller = { ...baseData.stroller, longest: { ...baseData.stroller.longest, title: "#strollerstats" } };
        const longest = buildSlides({ ...baseData, stroller }).find((s) => s.key === "longest");
        expect(longest.sub).toBe("That was your longest run with the stroller. Smashed it.");
    });

    test("longest slide quotes the cleaned-up title", () => {
        const longest = buildSlides(baseData).find((s) => s.key === "longest");
        expect(longest.sub).toMatch('"Half!"');
        expect(longest.sub).not.toMatch("#strollerstats");
    });
});
