import '@testing-library/jest-dom'

import {render, screen} from '@testing-library/react'

import RollUpShareCard from '../../components/RollUpShareCard'

const baseData = {
    year: 2026,
    first_name: "Ali",
    distance_unit: "mile",
    stroller: {
        total_distance: 241401.6,
        run_distance: 185000,
        walk_distance: 56401.6,
        activity_count: 60,
        run_count: 40,
        walk_count: 20,
        longest: { distance: 21097, sport_type: "Run", start_date: "2026-04-06T15:00:00Z", title: "Half! #strollerstats" },
        busiest_month: { month: 5, distance: 40000 },
        average_run_speed: 2.75,
    },
    pack: null,
    leaderboard: { opted_in: true, category: "run", rank: 41, participants: 132 },
}

const noRank = { opted_in: false, rank: null, participants: null }

describe("RollUpShareCard", () => {
    test("with pace and rank, busiest month is left off", () => {
        render(<RollUpShareCard data={baseData} />)
        expect(screen.getByText("STROLLER OUTINGS")).toBeInTheDocument()
        expect(screen.getByText("9:45 /mi")).toBeInTheDocument()
        expect(screen.getByText("#41 of 132")).toBeInTheDocument()
        expect(screen.getByText("2026 RUN RANK")).toBeInTheDocument()
        expect(screen.queryByText("BUSIEST MONTH")).not.toBeInTheDocument()
    })

    test("labels a walk rank as such", () => {
        render(<RollUpShareCard data={{ ...baseData, leaderboard: { opted_in: true, category: "walk", rank: 3, participants: 40 } }} />)
        expect(screen.getByText("2026 WALK RANK")).toBeInTheDocument()
        expect(screen.getByText("#3 of 40")).toBeInTheDocument()
    })

    test("without a rank, busiest month fills the grid", () => {
        render(<RollUpShareCard data={{ ...baseData, leaderboard: noRank }} />)
        expect(screen.getByText("AVG RUN PACE")).toBeInTheDocument()
        expect(screen.getByText("BUSIEST MONTH")).toBeInTheDocument()
    })

    test("walk-only without a rank keeps a 4-box grid", () => {
        const stroller = { ...baseData.stroller, run_distance: 0, run_count: 0, average_run_speed: null }
        render(<RollUpShareCard data={{ ...baseData, stroller, leaderboard: noRank }} />)
        expect(screen.queryByText("AVG RUN PACE")).not.toBeInTheDocument()
        expect(screen.queryByText("BUSIEST MONTH")).not.toBeInTheDocument()
    })

    test("carrier miles aren't on the card", () => {
        render(<RollUpShareCard data={{ ...baseData, pack: { total_distance: 61000, activity_count: 14 } }} />)
        expect(screen.queryByText(/carrier/)).not.toBeInTheDocument()
    })

    test("always shows the site", () => {
        render(<RollUpShareCard data={baseData} />)
        expect(screen.getByText("strollerstats.com/rollup")).toBeInTheDocument()
        expect(screen.getByText("Ali, you've been rolling!")).toBeInTheDocument()
        expect(screen.getByText("stroller miles in 2026 🐣")).toBeInTheDocument()
    })
})
