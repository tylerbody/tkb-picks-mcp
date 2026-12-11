import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { registerDomesticSoccerTools, SOCCER_LEAGUES } from "../src/europa/domesticTools.js";
import { SPORT_CONFIG } from "../src/constants.js";
import type { SGOEvent, SGOOdd } from "../src/types.js";

/**
 * v2.26.0 adds La Liga and Serie A to the SGO domestic soccer tools. Two rows in
 * SOCCER_LEAGUES; the parser and every guard are unchanged (tested in v2_22_0 and
 * v2_24_0). These tests pin the ids and prove each new key reaches SGO as its own
 * league and never answers for another.
 */

const NOW = Date.parse("2026-12-11T21:00:00Z");
const odd = (oddID: string, odds: string): SGOOdd => ({ oddID, statID: "points", byBookmaker: { draftkings: { odds } } }) as SGOOdd;
const event = (leagueID: string): SGOEvent =>
  ({
    eventID: "EV1",
    leagueID,
    status: { startsAt: "2026-12-13T19:45:00Z", started: false, completed: false },
    teams: { home: { teamID: "H", names: { long: "Home FC" } }, away: { teamID: "A", names: { long: "Away FC" } } },
    players: {},
    odds: Object.fromEntries([odd("points-home-reg-ml3way-home", "+120"), odd("points-all-reg-ml3way-draw", "+240"), odd("points-away-reg-ml3way-away", "+230")].map((o) => [o.oddID, o])),
  }) as unknown as SGOEvent;
const reg = (answer: () => unknown) => {
  const handlers: Record<string, (p: never) => Promise<any>> = {};
  const calls: Record<string, unknown>[] = [];
  registerDomesticSoccerTools({ registerTool: (n: string, _d: unknown, h: never) => { handlers[n] = h as never; } } as never, { getEvents: async (p: Record<string, unknown>) => { calls.push(p); return answer() as never; } } as never, () => NOW);
  return { handlers, calls };
};

describe("La Liga and Serie A", () => {
  test("league table: four leagues, SGO's ids, none a sport code", () => {
    assert.deepEqual(SOCCER_LEAGUES, {
      ligue1: { leagueID: "FR_LIGUE_1", name: "Ligue 1" },
      bundesliga: { leagueID: "BUNDESLIGA", name: "Bundesliga" },
      laliga: { leagueID: "LA_LIGA", name: "La Liga" },
      seriea: { leagueID: "IT_SERIE_A", name: "Serie A" },
    });
    assert.equal(Object.keys(SPORT_CONFIG).length, 12);
    const ids = Object.values(SPORT_CONFIG).map((c) => c.sgoLeagueID);
    assert.equal(ids.includes("LA_LIGA") || ids.includes("IT_SERIE_A"), false);
  });

  for (const [key, id, name] of [["laliga", "LA_LIGA", "La Liga"], ["seriea", "IT_SERIE_A", "Serie A"]] as const) {
    test(`${key} goes to ${id} on all three tools`, async () => {
      const c = reg(() => ({ data: [event(id)] }));
      const check = await c.handlers["tkb_soccer_check"]!({ league: key } as never);
      assert.equal(c.calls[0]!.leagueID, id);
      assert.match(check.content[0].text, new RegExp(`VERDICT: REACHABLE\\. The current key returned a ${name} match`));
      const m = reg(() => ({ data: [event(id)] }));
      const slate = await m.handlers["tkb_soccer_matches"]!({ league: key, date: "2026-12-13" } as never);
      assert.equal(m.calls[0]!.leagueID, id);
      assert.match(slate.content[0].text, new RegExp(`^${name}, Pacific day 2026-12-13 .*1 matches returned, 1 with a publishable match line`));
      assert.match(slate.content[0].text, /draftkings: home \+120 \/ draw \+240 \/ away \+230/);
      const o = reg(() => ({ data: [event(id)] }));
      const odds = await o.handlers["tkb_soccer_odds"]!({ league: key, eventID: "EV1" } as never);
      assert.equal(o.calls[0]!.leagueID, id);
      assert.match(odds.content[0].text, new RegExp(`^${name}: Home FC vs Away FC`));
    });
  }

  test("a league never answers for another", async () => {
    const check = await reg(() => ({ data: [event("IT_SERIE_A")] })).handlers["tkb_soccer_check"]!({ league: "laliga" } as never);
    assert.match(check.content[0].text, /VERDICT: UNEXPECTED\. SGO returned an event from league IT_SERIE_A, not LA_LIGA/);
    const slate = await reg(() => ({ data: [event("LA_LIGA")] })).handlers["tkb_soccer_matches"]!({ league: "seriea" } as never);
    assert.match(slate.content[0].text, /^Serie A.*0 matches returned.*1 events from another league were discarded/s);
    const odds = await reg(() => ({ data: [event("LA_LIGA")] })).handlers["tkb_soccer_odds"]!({ league: "seriea", eventID: "EV1" } as never);
    assert.ok(odds.isError);
    assert.match(odds.content[0].text, /Event EV1 is a LA_LIGA event, not Serie A/);
  });

  test("the refusal for an unknown league lists all four", async () => {
    const r = await reg(() => ({ data: [] })).handlers["tkb_soccer_check"]!({ league: "mls" } as never);
    assert.match(r.content[0].text, /league must be one of: ligue1, bundesliga, laliga, seriea\./);
  });
});
