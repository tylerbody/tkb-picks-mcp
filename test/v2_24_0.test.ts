import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { registerDomesticSoccerTools, SOCCER_LEAGUES, isTierRefusal } from "../src/europa/domesticTools.js";
import { MATCH_LINE_ODD_IDS, DEFAULT_BOOK_ORDER } from "../src/europa/europaLines.js";
import { SPORT_CONFIG } from "../src/constants.js";
import type { SGOEvent, SGOOdd } from "../src/types.js";

/**
 * v2.24.0 Ligue 1 and Bundesliga on SportsGameOdds, through the league-agnostic soccer
 * parser in src/europa/europaLines.ts (its guards are tested in v2_22_0.test.ts). These
 * tests cover what is new: the league argument reaching SGO as the right leagueID, a
 * league never answering for another, and SGO's plan refusal being named.
 */

const NOW = Date.parse("2026-12-11T01:00:00Z");
const odd = (oddID: string, byBookmaker: Record<string, { odds: string; overUnder?: string }>): SGOOdd => ({ oddID, statID: oddID.split("-")[0]!, byBookmaker }) as SGOOdd;
const event = (leagueID: string, over: Record<string, unknown> = {}): SGOEvent =>
  ({
    eventID: "EV1",
    leagueID,
    status: { startsAt: "2026-12-12T14:30:00Z", started: false, completed: false },
    teams: { home: { teamID: "H", names: { long: "Borussia Dortmund" } }, away: { teamID: "A", names: { long: "VfB Stuttgart" } } },
    players: { P1: { playerID: "P1", name: "Serhou Guirassy", teamID: "H" } },
    odds: Object.fromEntries(
      [
        odd("points-home-reg-ml3way-home", { draftkings: { odds: "-136" } }),
        odd("points-all-reg-ml3way-draw", { draftkings: { odds: "+310" } }),
        odd("points-away-reg-ml3way-away", { draftkings: { odds: "+330" } }),
        odd("points-all-reg-ou-over", { draftkings: { odds: "-125", overUnder: "3.5" } }),
        odd("points-all-reg-ou-under", { draftkings: { odds: "+100", overUnder: "3.5" } }),
        odd("shots_onGoal-P1-game-ou-over", { draftkings: { odds: "-115", overUnder: "1.5" } }),
        odd("shots_onGoal-P1-game-ou-under", { draftkings: { odds: "-115", overUnder: "1.5" } }),
      ].map((o) => [o.oddID, o])
    ),
    ...over,
  }) as unknown as SGOEvent;

const reg = (answer: (p: Record<string, unknown>) => unknown) => {
  const handlers: Record<string, (p: never) => Promise<any>> = {};
  const calls: Record<string, unknown>[] = [];
  const sgo = { getEvents: async (p: Record<string, unknown>) => { calls.push(p); const r = answer(p); if (r instanceof Error) throw r; return r as never; } };
  registerDomesticSoccerTools({ registerTool: (n: string, _d: unknown, h: never) => { handlers[n] = h as never; } } as never, sgo as never, () => NOW);
  return { handlers, calls };
};
const TIER = new Error('SportsGameOdds API error (400) while fetching events: {"success":false,"error":"The leagueID FR_LIGUE_1 is unavailable at your current subscription tier. Upgrade to unlock"}');

describe("league table", () => {
  test("the two leagues map to SGO's ids and are not sport codes", () => {
    assert.deepEqual(SOCCER_LEAGUES.ligue1, { leagueID: "FR_LIGUE_1", name: "Ligue 1" });
    assert.deepEqual(SOCCER_LEAGUES.bundesliga, { leagueID: "BUNDESLIGA", name: "Bundesliga" });
    assert.equal(Object.keys(SPORT_CONFIG).length, 12);
    const ids = Object.values(SPORT_CONFIG).map((c) => c.sgoLeagueID);
    assert.equal(ids.includes("FR_LIGUE_1") || ids.includes("BUNDESLIGA"), false);
  });
  test("three tools are registered", () => {
    assert.deepEqual(Object.keys(reg(() => ({ data: [] })).handlers).sort(), ["tkb_soccer_check", "tkb_soccer_matches", "tkb_soccer_odds"]);
  });
  test("isTierRefusal recognises SGO's refusal and nothing else", () => {
    assert.equal(isTierRefusal(TIER), true);
    assert.equal(isTierRefusal(new Error("SGO 429")), false);
  });
});

describe("tkb_soccer_check", () => {
  test("asks SGO for one event of the league named, and reports what it carries", async () => {
    const { handlers, calls } = reg(() => ({ data: [event("BUNDESLIGA")] }));
    const r = await handlers["tkb_soccer_check"]!({ league: "bundesliga" } as never);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.leagueID, "BUNDESLIGA");
    assert.equal(calls[0]!.limit, 1);
    assert.equal(calls[0]!.oddIDs, undefined);
    assert.match(r.content[0].text, /BUNDESLIGA ACCESS CHECK, leagueID BUNDESLIGA\. SGO cost: about 1 entity/);
    assert.match(r.content[0].text, /VERDICT: REACHABLE\. The current key returned a Bundesliga match/);
    assert.match(r.content[0].text, /3-way ML PRICED.*total PRICED/);
    assert.match(r.content[0].text, /Player props at the default books: 1 rows across 1 players/);
  });
  test("ligue1 goes to FR_LIGUE_1, looks back once when nothing is upcoming", async () => {
    const { handlers, calls } = reg(() => ({ data: [] }));
    const r = await handlers["tkb_soccer_check"]!({ league: "ligue1" } as never);
    assert.deepEqual(calls.map((c) => c.leagueID), ["FR_LIGUE_1", "FR_LIGUE_1"]);
    assert.match(r.content[0].text, /VERDICT: NOTHING RETURNED/);
    assert.equal(r.isError, undefined);
  });
  test("an event from another league is not counted as access", async () => {
    const r = await reg(() => ({ data: [event("BUNDESLIGA")] })).handlers["tkb_soccer_check"]!({ league: "ligue1" } as never);
    assert.match(r.content[0].text, /VERDICT: UNEXPECTED\. SGO returned an event from league BUNDESLIGA, not FR_LIGUE_1/);
    assert.equal(r.structuredContent.reachable, false);
  });
  test("SGO's plan refusal is named, on every tool", async () => {
    for (const [name, args] of [["tkb_soccer_check", { league: "ligue1" }], ["tkb_soccer_matches", { league: "ligue1" }], ["tkb_soccer_odds", { league: "ligue1", eventID: "EV1" }]] as const) {
      const r = await reg(() => TIER).handlers[name]!(args as never);
      assert.ok(r.isError, name);
      assert.match(r.content[0].text, /Ligue 1 \(FR_LIGUE_1\): NOT ON THIS SGO PLAN/, name);
    }
    const other = await reg(() => new Error("SGO 429")).handlers["tkb_soccer_check"]!({ league: "ligue1" } as never);
    assert.match(other.content[0].text, /Ligue 1 check failed: SGO 429/);
    assert.doesNotMatch(other.content[0].text, /NOT ON THIS SGO PLAN/);
  });
  test("an unknown league is refused before any request", async () => {
    for (const name of ["tkb_soccer_check", "tkb_soccer_matches", "tkb_soccer_odds"]) {
      const { handlers, calls } = reg(() => ({ data: [event("BUNDESLIGA")] }));
      const r = await handlers[name]!({ league: "eredivisie", eventID: "EV1" } as never);
      assert.ok(r.isError, name);
      assert.match(r.content[0].text, /league must be one of: ligue1, bundesliga/);
      assert.equal(calls.length, 0, name);
    }
  });
});

describe("tkb_soccer_matches", () => {
  test("narrowed to match lines at the default books for the league named", async () => {
    const { handlers, calls } = reg(() => ({ data: [event("BUNDESLIGA")] }));
    const r = await handlers["tkb_soccer_matches"]!({ league: "bundesliga", date: "2026-12-12" } as never);
    assert.equal(calls[0]!.leagueID, "BUNDESLIGA");
    assert.equal(calls[0]!.oddIDs, MATCH_LINE_ODD_IDS.join(","));
    assert.equal(calls[0]!.bookmakerID, DEFAULT_BOOK_ORDER.join(","));
    assert.equal(calls[0]!.startsAfter, "2026-12-12T08:00:00.000Z");
    assert.match(r.content[0].text, /^Bundesliga, Pacific day 2026-12-12 .*: 1 matches returned, 1 with a publishable match line\. SGO cost: about 1 entities/);
    assert.match(r.content[0].text, /Borussia Dortmund vs VfB Stuttgart \| id EV1\n {2}3-way ML, regulation \(home = Borussia Dortmund, away = VfB Stuttgart\): draftkings: home -140 \/ draw \+310 \/ away \+330/);
    assert.equal(r.structuredContent.matches[0].props, undefined);
  });
  test("another league's events are discarded, a filter miss is named, an empty slate says why", async () => {
    const wrong = await reg(() => ({ data: [event("BUNDESLIGA"), event("FR_LIGUE_1", { eventID: "X" })] })).handlers["tkb_soccer_matches"]!({ league: "bundesliga" } as never);
    assert.match(wrong.content[0].text, /1 matches returned.*1 events from another league were discarded/);
    const miss = await reg(() => ({ data: [event("BUNDESLIGA")] })).handlers["tkb_soccer_matches"]!({ league: "bundesliga", team: "bayern" } as never);
    assert.match(miss.content[0].text, /No match in this window involves "bayern"\. Matches SGO returned: Borussia Dortmund vs VfB Stuttgart\./);
    const { handlers, calls } = reg(() => ({ data: [] }));
    const empty = await handlers["tkb_soccer_matches"]!({ league: "ligue1" } as never);
    assert.equal(calls[0]!.startsBefore, "2026-12-19T01:00:00.000Z", "default window is the next 8 days");
    assert.match(empty.content[0].text, /Nothing to show\. Two causes look identical.*tkb_soccer_check/);
  });
  test("a capped fetch says TRUNCATED and honours a string limit", async () => {
    const { handlers, calls } = reg(() => ({ data: [event("BUNDESLIGA")], nextCursor: "abc" }));
    const r = await handlers["tkb_soccer_matches"]!({ league: "bundesliga", limit: "1" } as never);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.limit, 1);
    assert.match(r.content[0].text, /TRUNCATED at 1/);
  });
});

describe("tkb_soccer_odds", () => {
  test("one event by id in the league named, lines and props", async () => {
    const { handlers, calls } = reg(() => ({ data: [event("BUNDESLIGA")] }));
    const r = await handlers["tkb_soccer_odds"]!({ league: "bundesliga", eventID: "EV1" } as never);
    assert.deepEqual(calls[0], { leagueID: "BUNDESLIGA", eventIDs: "EV1", bookmakerID: DEFAULT_BOOK_ORDER.join(","), limit: 1 });
    assert.match(r.content[0].text, /^Bundesliga: Borussia Dortmund vs VfB Stuttgart/);
    assert.match(r.content[0].text, /MATCH LINES\n3-way ML/);
    assert.match(r.content[0].text, /Serhou Guirassy \(Borussia Dortmund\) \| Shots On Target \| draftkings 1\.5: over -120 \/ under -120/);
  });
  test("include, filters and clipping take effect", async () => {
    const one = () => reg(() => ({ data: [event("BUNDESLIGA")] })).handlers["tkb_soccer_odds"]!;
    assert.doesNotMatch((await one()({ league: "bundesliga", eventID: "EV1", include: "lines" } as never)).content[0].text, /PLAYER PROPS/);
    assert.match((await one()({ league: "bundesliga", eventID: "EV1", include: "lines" } as never)).content[0].text, /NOT SHOWN: player market \(props not requested\) 2/);
    assert.doesNotMatch((await one()({ league: "bundesliga", eventID: "EV1", include: "props" } as never)).content[0].text, /MATCH LINES/);
    assert.match((await one()({ league: "bundesliga", eventID: "EV1", player: "nobody" } as never)).content[0].text, /No prop row matches that filter/);
    assert.match((await one()({ league: "bundesliga", eventID: "EV1", player: "guirassy", market: "shots on" } as never)).content[0].text, /1 after player "guirassy" and market "shots on"/);
  });
  test("a missing id, another event, another league and a started match are refused by name", async () => {
    assert.match((await reg(() => ({ data: [] })).handlers["tkb_soccer_odds"]!({ league: "ligue1", eventID: "NOPE" } as never)).content[0].text, /No Ligue 1 event came back for id NOPE/);
    assert.match((await reg(() => ({ data: [event("BUNDESLIGA")] })).handlers["tkb_soccer_odds"]!({ league: "bundesliga", eventID: "OTHER" } as never)).content[0].text, /No Bundesliga event came back for id OTHER/);
    const lg = await reg(() => ({ data: [event("BUNDESLIGA")] })).handlers["tkb_soccer_odds"]!({ league: "ligue1", eventID: "EV1" } as never);
    assert.ok(lg.isError);
    assert.match(lg.content[0].text, /Event EV1 is a BUNDESLIGA event, not Ligue 1/);
    const live = await reg(() => ({ data: [event("BUNDESLIGA", { status: { startsAt: "2026-12-10T19:30:00Z", live: true, displayShort: "2nd" } })] })).handlers["tkb_soccer_odds"]!({ league: "bundesliga", eventID: "EV1" } as never);
    assert.match(live.content[0].text, /WITHHELD: The match has started \(2nd\)/);
    assert.doesNotMatch(live.content[0].text, /MATCH LINES/);
  });
});

describe("wiring", () => {
  const idx = readFileSync(join(import.meta.dirname, "..", "src", "index.ts"), "utf8");
  test("registered in src/index.ts with the SGO client", () => {
    assert.match(idx, /import \{ registerDomesticSoccerTools \} from "\.\/europa\/domesticTools\.js";/);
    assert.match(idx, /^\s*registerDomesticSoccerTools\(server, sgo\);$/m);
  });
});
