import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { registerEspnCupTools, espnSoccerScoreboardUrl, ESPN_SOCCER_COMPETITIONS } from "../src/europa/espnCupTools.js";
import { SPORT_CONFIG } from "../src/constants.js";

/**
 * v2.27.0 FA Cup match lines from ESPN (DraftKings). The parser is the Europa League
 * ESPN parser, whose guards are tested in v2_23_0.test.ts. These tests cover what is
 * new: the competition reaching ESPN as the right path, the Pacific day window, the
 * "no prices posted" case that FA Cup ties may hit, and the current-round fallback.
 */

type O = Record<string, unknown>;
const NOW = Date.parse("2027-01-09T01:00:00Z"); // 5 PM Pacific on Jan 8
const side = (close: O, open?: O) => ({ close, ...(open ? { open } : {}) });
const dk = (): O => ({
  provider: { id: "100", name: "DraftKings" },
  details: "ARS -450",
  overUnder: 3.5,
  drawOdds: { moneyLine: 600 },
  moneyline: { home: side({ odds: "+1100" }), away: side({ odds: "-450" }, { odds: "-400" }), draw: side({ odds: "+600" }) },
  pointSpread: { home: side({ line: "+1.5", odds: "+105" }), away: side({ line: "-1.5", odds: "-135" }) },
  total: { over: side({ line: "o3.5", odds: "+105" }), under: side({ line: "u3.5", odds: "-135" }) },
});
const ev = (id: string, date: string, odds: unknown[], state = "pre"): O => ({
  id,
  date,
  status: { type: { state } },
  competitions: [
    {
      date,
      competitors: [
        { id: "359", homeAway: "away", team: { id: "359", displayName: "Arsenal", abbreviation: "ARS" } },
        { id: "9001", homeAway: "home", team: { id: "9001", displayName: "Tamworth", abbreviation: "TAM" } },
      ],
      odds,
    },
  ],
});
const reg = (byUrl: (url: string) => unknown) => {
  const handlers: Record<string, (p: never) => Promise<any>> = {};
  const urls: string[] = [];
  const espn = { fetchRawEspn: async (url: string) => { urls.push(url); const r = byUrl(url); return (r === null ? { ok: false, elapsedMs: 1, url, reason: "ESPN returned HTTP 403." } : { ok: true, status: 200, elapsedMs: 1, url, data: r }) as never; } };
  registerEspnCupTools({ registerTool: (n: string, _d: unknown, h: never) => { handlers[n] = h as never; } } as never, espn as never, () => NOW);
  return { handler: handlers["tkb_soccer_espn_lines"]!, urls, names: Object.keys(handlers) };
};

describe("FA Cup via ESPN", () => {
  test("competition table and URL", () => {
    assert.deepEqual(ESPN_SOCCER_COMPETITIONS, { facup: { path: "eng.fa", name: "FA Cup" } });
    assert.equal(espnSoccerScoreboardUrl("eng.fa", "20270109"), "https://site.web.api.espn.com/apis/site/v2/sports/soccer/eng.fa/scoreboard?dates=20270109&limit=200");
    assert.equal(espnSoccerScoreboardUrl("eng.fa"), "https://site.web.api.espn.com/apis/site/v2/sports/soccer/eng.fa/scoreboard?limit=200");
    assert.equal(Object.keys(SPORT_CONFIG).length, 12, "not a sport code");
    assert.deepEqual(reg(() => ({ events: [] })).names, ["tkb_soccer_espn_lines"]);
  });

  test("reads the FA Cup path for the day and the next, keeps the Pacific day, labels by homeAway", async () => {
    const c = reg((u) => (u.includes("20270109") ? { events: [ev("E1", "2027-01-09T12:30Z", [dk()]), ev("E2", "2027-01-10T12:00Z", [dk()])] } : { events: [] }));
    const r = await c.handler({ competition: "facup", date: "2027-01-09" } as never);
    assert.deepEqual(c.urls, [espnSoccerScoreboardUrl("eng.fa", "20270109"), espnSoccerScoreboardUrl("eng.fa", "20270110")]);
    assert.match(r.content[0].text, /^FA Cup, Pacific day 2027-01-09 .*: 1 matches on ESPN, 1 with a publishable DraftKings line\. SGO cost: 0 entities/);
    assert.match(r.content[0].text, /3-way prices settle on 90 minutes/);
    assert.match(r.content[0].text, /Tamworth vs Arsenal \| espn E1\n {2}3-way ML, regulation: Tamworth \+1100 \/ Draw \+600 \/ Arsenal -450/);
    assert.match(r.content[0].text, /Spread: Tamworth \+1\.5 \(\+110\) \/ Arsenal -1\.5 \(-140\)/);
    assert.equal(r.structuredContent.matches.length, 1);
  });

  test("a tie with no prices says so instead of looking empty", async () => {
    const none = await reg((u) => (u.includes("20270109") ? { events: [ev("E1", "2027-01-09T12:30Z", [])] } : { events: [] })).handler({ competition: "facup", date: "2027-01-09" } as never);
    assert.match(none.content[0].text, /1 matches on ESPN, 0 with a publishable DraftKings line/);
    assert.match(none.content[0].text, /WITHHELD: No odds posted on ESPN for this match yet\./);
    const nulls = await reg((u) => (u.includes("20270109") ? { events: [ev("E1", "2027-01-09T12:30Z", [null])] } : { events: [] })).handler({ competition: "facup", date: "2027-01-09" } as never);
    assert.match(nulls.content[0].text, /WITHHELD: No odds posted on ESPN for this match yet\./, "ESPN's [null] odds array is read as no odds");
    const live = await reg((u) => (u.includes("20270109") ? { events: [ev("E1", "2027-01-09T12:30Z", [dk()], "in")] } : { events: [] })).handler({ competition: "facup", date: "2027-01-09" } as never);
    assert.match(live.content[0].text, /WITHHELD: The match is in progress/);
    assert.doesNotMatch(live.content[0].text, /\+1100/);
  });

  test("an empty day reads ESPN's current round once and reports its dates", async () => {
    const c = reg((u) => (u.includes("dates=") ? { events: [] } : { events: [ev("E1", "2027-01-09T12:30Z", [dk()]), ev("E2", "2027-01-10T15:00Z", [dk()], "post")] }));
    const r = await c.handler({ competition: "facup" } as never);
    assert.match(c.urls[0]!, /dates=20270108/, "default date is today in Pacific");
    assert.equal(c.urls.length, 3);
    assert.equal(c.urls[2], espnSoccerScoreboardUrl("eng.fa"));
    assert.match(r.content[0].text, /No FA Cup match kicks off inside this Pacific day\. ESPN's current FA Cup round lists 2 matches \(1 not yet started\) on these UTC dates: 2027-01-09, 2027-01-10\./);
    assert.equal(r.isError, undefined);
    const noRound = await reg(() => ({ events: [] })).handler({ competition: "facup" } as never);
    assert.match(noRound.content[0].text, /ESPN's current FA Cup round lists no matches\./);
  });

  test("team filter, filter miss, ESPN failure and an unknown competition", async () => {
    const one = () => reg((u) => (u.includes("20270109") ? { events: [ev("E1", "2027-01-09T12:30Z", [dk()])] } : { events: [] }));
    assert.match((await one().handler({ competition: "facup", date: "2027-01-09", team: "arsenal" } as never)).content[0].text, /1 matching "arsenal"/);
    assert.match((await one().handler({ competition: "facup", date: "2027-01-09", team: "chelsea" } as never)).content[0].text, /No match on this day involves "chelsea"\. On ESPN: Tamworth vs Arsenal\./);
    const down = await reg(() => null).handler({ competition: "facup", date: "2027-01-09" } as never);
    assert.ok(down.isError);
    assert.match(down.content[0].text, /ESPN FA Cup scoreboard unreachable/);
    const half = await reg((u) => (u.includes("20270109") ? { events: [ev("E1", "2027-01-09T12:30Z", [dk()])] } : null)).handler({ competition: "facup", date: "2027-01-09" } as never);
    assert.match(half.content[0].text, /One of two ESPN requests failed/);
    const bad = reg(() => ({ events: [] }));
    const r = await bad.handler({ competition: "copadelrey" } as never);
    assert.ok(r.isError);
    assert.match(r.content[0].text, /competition must be one of: facup\./);
    assert.equal(bad.urls.length, 0);
  });

  test("registered in src/index.ts with the ESPN client", () => {
    const idx = readFileSync(join(import.meta.dirname, "..", "src", "index.ts"), "utf8");
    assert.match(idx, /^\s*registerEspnCupTools\(server, espn\);$/m);
  });
});
