import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  europaScoreboardUrl,
  parseEspnEuropaEvent,
  parseEspnEuropaScoreboard,
  espnEuropaText,
  catalogLeagues,
  isEuropaLeagueName,
  summarizeMoviOdds,
} from "../src/europa/espnEuropaLines.js";
import { registerEuropaFreeTools, pacificToday } from "../src/europa/freeTools.js";

/**
 * v2.23.0 Europa League free sources: DraftKings lines via ESPN, and a bet365
 * (MoviOdds) coverage diagnostic. The ESPN fixture follows the payload read on
 * 2026-12-09 (TSG Hoffenheim at Anderlecht, event 401915511): the basketball odds shape
 * plus `moneyline.draw` and `drawOdds.moneyLine`.
 */

type O = Record<string, unknown>;
const side = (close: O, open?: O) => ({ close, ...(open ? { open } : {}) });
const dk = (over: O = {}): O => ({
  provider: { id: "100", name: "DraftKings", priority: 1 },
  details: "TSG +150",
  overUnder: 3.5,
  drawOdds: { moneyLine: 280 },
  moneyline: {
    home: side({ odds: "+160" }, { odds: "+140" }),
    away: side({ odds: "+150" }, { odds: "+170" }),
    draw: side({ odds: "+280" }, { odds: "+255" }),
  },
  pointSpread: { home: side({ line: "+0.5", odds: "-190" }), away: side({ line: "-0.5", odds: "+135" }) },
  total: { over: side({ line: "o3.5", odds: "+130" }), under: side({ line: "u3.5", odds: "-160" }, { line: "u3.5", odds: "-175" }) },
  ...over,
});
const ev = (odds: unknown[] = [dk()], over: O = {}): O => ({
  id: "401915511",
  date: "2026-12-10T17:45Z",
  status: { type: { state: "pre" } },
  competitions: [
    {
      date: "2026-12-10T17:45Z",
      // Away listed FIRST on purpose: position must never decide the side.
      competitors: [
        { id: "7911", homeAway: "away", team: { id: "7911", displayName: "TSG Hoffenheim", abbreviation: "TSG" } },
        { id: "441", homeAway: "home", team: { id: "441", displayName: "Anderlecht", abbreviation: "AND" } },
      ],
      odds,
    },
  ],
  ...over,
});

describe("ESPN Europa League lines", () => {
  test("scoreboard URL is the uefa.europa path on the host Render can reach", () => {
    assert.equal(europaScoreboardUrl("20261210"), "https://site.web.api.espn.com/apis/site/v2/sports/soccer/uefa.europa/scoreboard?dates=20261210&limit=200");
  });

  test("a clean match: sides by homeAway, three-way, spread labelled with the home number, total", () => {
    const m = parseEspnEuropaEvent(ev())!;
    assert.equal(m.matchup, "Anderlecht vs TSG Hoffenheim");
    assert.equal(m.home, "Anderlecht");
    assert.equal(m.provider, "DraftKings");
    assert.deepEqual(m.threeWay!.home, { americanOdds: "+160", roundedOdds: "+160", open: "+140" });
    assert.deepEqual(m.threeWay!.draw, { americanOdds: "+280", roundedOdds: "+280", open: "+255" });
    assert.deepEqual(m.threeWay!.away, { americanOdds: "+150", roundedOdds: "+150", open: "+170" });
    assert.equal(m.spread!.line, "+0.5");
    assert.deepEqual(m.spread!.away, { americanOdds: "+135", roundedOdds: "+140", open: null });
    assert.equal(m.total!.line, "3.5");
    assert.equal(m.total!.under.open, "-175");
    assert.deepEqual(m.withheld, []);
    assert.equal(
      espnEuropaText(m),
      "2026-12-10T17:45Z | Anderlecht vs TSG Hoffenheim | espn 401915511\n" +
        "  3-way ML, regulation: Anderlecht +160 / Draw +280 / TSG Hoffenheim +150 (opened +140 / +255 / +170)\n" +
        "  Spread: Anderlecht +0.5 (-190) / TSG Hoffenheim -0.5 (+140)\n" +
        "  Total goals 3.5: over +130 / under -160"
    );
  });

  test("a started or finished match is withheld whole", () => {
    const live = parseEspnEuropaEvent(ev([dk()], { status: { type: { state: "in" } } }))!;
    assert.equal(live.threeWay, null);
    assert.equal(live.priced, false);
    assert.match(live.withheld[0]!, /in progress/);
    assert.match(parseEspnEuropaEvent(ev([dk()], { status: { type: { state: "post" } } }))!.withheld[0]!, /finished/);
  });

  test("only DraftKings is read, and a missing book is said, not guessed", () => {
    const other = parseEspnEuropaEvent(ev([dk({ provider: { id: "58", name: "ESPN BET" } })]))!;
    assert.equal(other.priced, false);
    assert.match(other.withheld[0]!, /No DraftKings line; providers present: ESPN BET/);
    assert.match(parseEspnEuropaEvent(ev([]))!.withheld[0]!, /No odds posted on ESPN/);
  });

  test("three-way needs all three sides and a sane overround", () => {
    const noDraw = parseEspnEuropaEvent(ev([dk({ moneyline: { home: side({ odds: "+160" }), away: side({ odds: "+150" }) }, drawOdds: {} })]))!;
    assert.equal(noDraw.threeWay, null);
    assert.match(noDraw.withheld.join(" "), /3-way ML not posted .*draw "missing"/);
    const off = parseEspnEuropaEvent(ev([dk({ moneyline: { home: side({ odds: "OFF" }), away: side({ odds: "+150" }), draw: side({ odds: "+280" }) } })]))!;
    assert.equal(off.threeWay, null);
    const low = parseEspnEuropaEvent(ev([dk({ details: "", drawOdds: {}, moneyline: { home: side({ odds: "+300" }), away: side({ odds: "+300" }), draw: side({ odds: "+300" }) } })]))!;
    assert.match(low.withheld.join(" "), /imply 75\.0%, outside/);
    const high = parseEspnEuropaEvent(ev([dk({ details: "", drawOdds: {}, moneyline: { home: side({ odds: "-200" }), away: side({ odds: "-200" }), draw: side({ odds: "-200" }) } })]))!;
    assert.equal(high.threeWay, null);
  });

  test("the draw price must agree with ESPN's separate drawOdds field", () => {
    const m = parseEspnEuropaEvent(ev([dk({ drawOdds: { moneyLine: 300 } })]))!;
    assert.equal(m.threeWay, null);
    assert.match(m.withheld.join(" "), /draw price \+280 disagrees with drawOdds \+300/);
    assert.ok(m.total, "the other markets are judged on their own");
  });

  test("ESPN's one-line summary must agree with the side it names", () => {
    const m = parseEspnEuropaEvent(ev([dk({ details: "AND +150" })]))!;
    assert.equal(m.threeWay, null);
    assert.match(m.withheld.join(" "), /summary "AND \+150" gives Anderlecht \+150, but that side's price reads \+160/);
    const unknownAbbr = parseEspnEuropaEvent(ev([dk({ details: "XYZ +999" })]))!;
    assert.ok(unknownAbbr.threeWay, "a summary naming neither team proves nothing and blocks nothing");
  });

  test("a team id inside the odds object that contradicts the competitor withholds everything", () => {
    const m = parseEspnEuropaEvent(ev([dk({ homeTeamOdds: { team: { id: "7911" } } })]))!;
    assert.equal(m.priced, false);
    assert.match(m.withheld[0]!, /home team id inside the odds object \(7911\) does not match/);
  });

  test("spread: mirror, overround, and never the moneyline underdog laying goals", () => {
    const skew = parseEspnEuropaEvent(ev([dk({ pointSpread: { home: side({ line: "+0.5", odds: "-190" }), away: side({ line: "-1.5", odds: "+135" }) } })]))!;
    assert.match(skew.withheld.join(" "), /not mirror images/);
    const flipped = parseEspnEuropaEvent(ev([dk({ pointSpread: { home: side({ line: "-0.5", odds: "+135" }), away: side({ line: "+0.5", odds: "-190" }) } })]))!;
    assert.equal(flipped.spread, null);
    assert.match(flipped.withheld.join(" "), /moneyline favours the away team but the home team is laying goals/);
    const wide = parseEspnEuropaEvent(ev([dk({ pointSpread: { home: side({ line: "+0.5", odds: "+200" }), away: side({ line: "-0.5", odds: "+200" }) } })]))!;
    assert.match(wide.withheld.join(" "), /Spread withheld: \+200 \/ \+200 imply 66\.7%/);
    const pk = parseEspnEuropaEvent(ev([dk({ pointSpread: { home: side({ line: "PK", odds: "-110" }), away: side({ line: "pk", odds: "-110" }) } })]))!;
    assert.equal(pk.spread!.line, "PK");
    assert.match(espnEuropaText(pk), /Spread: Anderlecht PK \(-110\) \/ TSG Hoffenheim PK \(-110\)/);
  });

  test("total: one number on both sides, equal to overUnder, sane overround", () => {
    const split = parseEspnEuropaEvent(ev([dk({ total: { over: side({ line: "o3.5", odds: "+130" }), under: side({ line: "u2.5", odds: "-160" }) } })]))!;
    assert.match(split.withheld.join(" "), /over 3\.5 and under 2\.5 disagree/);
    const ou = parseEspnEuropaEvent(ev([dk({ overUnder: 2.5 })]))!;
    assert.match(ou.withheld.join(" "), /overUnder 2\.5 disagrees with the priced line 3\.5/);
    const wide = parseEspnEuropaEvent(ev([dk({ total: { over: side({ line: "o3.5", odds: "+200" }), under: side({ line: "u3.5", odds: "+200" }) } })]))!;
    assert.equal(wide.total, null);
  });

  test("an event with no home or away team is unparsed and counted", () => {
    const bad = { id: "1", competitions: [{ competitors: [{ homeAway: "home", team: {} }] }] };
    assert.equal(parseEspnEuropaEvent(bad), null);
    const sb = parseEspnEuropaScoreboard({ leagues: [{ name: "UEFA Europa League" }], events: [ev(), bad] });
    assert.equal(sb.matches.length, 1);
    assert.equal(sb.unparsed, 1);
    assert.equal(sb.leagueName, "UEFA Europa League");
  });
});

describe("bet365 (MoviOdds) coverage summary", () => {
  test("league names are read from the catalog and Europa League excludes the Conference League", () => {
    const c = catalogLeagues({ fixtures: [{ league: "UEFA Europa League" }, { league: "UEFA Europa League" }, { league: "UEFA Europa Conference League" }, { league_name: "England Premier League" }] });
    assert.deepEqual(c.leagues, { "UEFA Europa League": 2, "UEFA Europa Conference League": 1, "England Premier League": 1 });
    assert.equal(isEuropaLeagueName("UEFA Europa League"), true);
    assert.equal(isEuropaLeagueName("UEFA Europa Conference League"), false);
    assert.equal(isEuropaLeagueName("UEFA Champions League"), false);
    assert.deepEqual(catalogLeagues({ fixtures: [{ a: 1, b: 2 }] }).firstFixtureKeys, ["a", "b"]);
  });

  test("groups are counted, and player prop groups are flagged by id or name", () => {
    const s = summarizeMoviOdds({
      matches: [
        { home: "Anderlecht", away: "Hoffenheim", league: "UEFA Europa League", quotes: [{ group_id: "40", group_name: "Full Time Result", label: "Draw" }, { group_id: "50920", group_name: "Shots On Target", label: "Player A" }] },
        { home: "Celtic", away: "Omonia", league: "UEFA Europa League", quotes: [{ group_id: "40", group_name: "Full Time Result", label: "Celtic" }, { group_id: "999", group_name: "Anytime Goalscorer", label: "Player B" }] },
        { home: "X", away: "Y", league: "UEFA Europa League", quotes: [] },
      ],
    });
    assert.equal(s.matches, 3);
    assert.equal(s.matchesWithQuotes, 2);
    assert.equal(s.quotes, 4);
    assert.deepEqual(s.groups.filter((g) => g.playerProp).map((g) => g.groupId).sort(), ["50920", "999"]);
    assert.deepEqual(s.groups.find((g) => g.groupId === "40"), { groupId: "40", groupName: "Full Time Result", quotes: 2, matches: 2, playerProp: false, sampleLabel: "Draw" });
  });
});

describe("tools", () => {
  const NOW = Date.parse("2026-12-10T03:00:00Z"); // 7 PM Pacific on Dec 9
  const capture = () => {
    const handlers: Record<string, (p: never) => Promise<any>> = {};
    return { server: { registerTool: (n: string, _d: unknown, h: never) => { handlers[n] = h as never; } } as never, handlers };
  };
  const fakeEspn = (byUrl: (url: string) => unknown) => {
    const urls: string[] = [];
    return { urls, espn: { fetchRawEspn: async (url: string) => { urls.push(url); const r = byUrl(url); return (r === null ? { ok: false, elapsedMs: 1, url, reason: "ESPN returned HTTP 403." } : { ok: true, status: 200, elapsedMs: 1, url, data: r }) as never; } } as never };
  };
  const fakeMovi = (answers: Record<string, unknown>, hasKey = true) => {
    const calls: { path: string; params: Record<string, unknown> }[] = [];
    return { calls, movi: { hasKey, get: async (path: string, params: Record<string, unknown>) => { calls.push({ path, params }); return answers[path] as never; } } };
  };
  const reg = (espn: unknown, movi: unknown) => {
    const { server, handlers } = capture();
    registerEuropaFreeTools(server, espn as never, movi as never, () => NOW);
    return handlers;
  };
  const noMovi = fakeMovi({}).movi;

  test("pacificToday reads the Pacific calendar, not UTC", () => {
    assert.equal(pacificToday(NOW), "2026-12-09");
    assert.equal(pacificToday(Date.parse("2026-12-10T08:00:00Z")), "2026-12-10");
  });

  test("lines: reads the day and the next, keeps kickoffs inside the Pacific day, costs no SGO", async () => {
    const f = fakeEspn((u) => (u.includes("20261210") ? { events: [ev(), ev([dk()], { id: "X2", competitions: [{ ...(ev().competitions as O[])[0], date: "2026-12-11T20:00Z" }] })] } : { events: [] }));
    const r = await reg(f.espn, noMovi)["tkb_europa_espn_lines"]!({ date: "2026-12-10" } as never);
    assert.deepEqual(f.urls, [europaScoreboardUrl("20261210"), europaScoreboardUrl("20261211")]);
    assert.match(r.content[0].text, /1 matches on ESPN, 1 with a publishable DraftKings line\. SGO cost: 0 entities/);
    assert.match(r.content[0].text, /Anderlecht \+160 \/ Draw \+280 \/ TSG Hoffenheim \+150/);
    assert.equal(r.structuredContent.matches.length, 1);
  });

  test("lines: default date is today in Pacific, and an empty day says so without erroring", async () => {
    const f = fakeEspn(() => ({ events: [ev()] }));
    const r = await reg(f.espn, noMovi)["tkb_europa_espn_lines"]!({} as never);
    assert.match(f.urls[0]!, /dates=20261209/);
    assert.match(r.content[0].text, /No Europa League match kicks off inside this Pacific day \(1 on ESPN's two dates fall outside it, kicking off 2026-12-10 UTC\)/);
    assert.equal(r.isError, undefined);
  });

  test("lines: team filter, filter miss, withheld match, and ESPN failure", async () => {
    const one = () => fakeEspn((u) => (u.includes("20261210") ? { events: [ev()] } : { events: [] })).espn;
    const hit = await reg(one(), noMovi)["tkb_europa_espn_lines"]!({ date: "2026-12-10", team: "hoffen" } as never);
    assert.match(hit.content[0].text, /1 matching "hoffen"/);
    const miss = await reg(one(), noMovi)["tkb_europa_espn_lines"]!({ date: "2026-12-10", team: "celtic" } as never);
    assert.match(miss.content[0].text, /No match on this day involves "celtic"\. On ESPN: Anderlecht vs TSG Hoffenheim\./);
    const live = fakeEspn((u) => (u.includes("20261210") ? { events: [ev([dk()], { status: { type: { state: "in" } } })] } : { events: [] })).espn;
    const w = await reg(live, noMovi)["tkb_europa_espn_lines"]!({ date: "2026-12-10" } as never);
    assert.match(w.content[0].text, /0 with a publishable DraftKings line/);
    assert.match(w.content[0].text, /WITHHELD: The match is in progress/);
    assert.doesNotMatch(w.content[0].text, /\+160/);
    const down = await reg(fakeEspn(() => null).espn, noMovi)["tkb_europa_espn_lines"]!({ date: "2026-12-10" } as never);
    assert.ok(down.isError);
    assert.match(down.content[0].text, /scoreboard unreachable/);
    const half = await reg(fakeEspn((u) => (u.includes("20261210") ? { events: [ev()] } : null)).espn, noMovi)["tkb_europa_espn_lines"]!({ date: "2026-12-10" } as never);
    assert.match(half.content[0].text, /One of two ESPN requests failed/);
  });

  const catalog = { ok: true, status: 200, data: { fixtures: [{ league: "UEFA Europa League" }, { league: "UEFA Europa Conference League" }, { league: "Spain La Liga" }] } };
  const board = (quotes: unknown[]) => ({ ok: true, status: 200, data: { matches: [{ home: "Anderlecht", away: "Hoffenheim", league: "UEFA Europa League", quotes }] } });
  const espnNone = fakeEspn(() => ({ events: [] })).espn;

  test("bet365 check: catalog then odds for the Europa League name only, props flagged", async () => {
    const m = fakeMovi({ "/catalog": catalog, "/odds": board([{ group_id: "40", group_name: "Full Time Result", label: "Draw" }, { group_id: "50921", group_name: "Shots", label: "Player A" }]) });
    const r = await reg(espnNone, m.movi)["tkb_europa_bet365_check"]!({} as never);
    assert.deepEqual(m.calls, [{ path: "/catalog", params: { sport: "soccer" } }, { path: "/odds", params: { sport: "soccer", league: "UEFA Europa League" } }]);
    assert.match(r.content[0].text, /VERDICT: PLAYER PROPS PRESENT\. 1 player prop group/);
    assert.match(r.content[0].text, /Shots \[group 50921\]: 1 quotes on 1 matches, e\.g\. "Player A"/);
    assert.match(r.content[0].text, /DIAGNOSTIC ONLY/);
    assert.equal(r.structuredContent.playerPropGroups.length, 1);
  });

  test("bet365 check: main lines only is a named verdict, and no quotes is another", async () => {
    const main = await reg(espnNone, fakeMovi({ "/catalog": catalog, "/odds": board([{ group_id: "40", group_name: "Full Time Result", label: "Draw" }]) }).movi)["tkb_europa_bet365_check"]!({} as never);
    assert.match(main.content[0].text, /VERDICT: NO PLAYER PROPS came back with this key/);
    assert.match(main.content[0].text, /Full Time Result \[group 40\]/);
    const empty = await reg(espnNone, fakeMovi({ "/catalog": catalog, "/odds": board([]) }).movi)["tkb_europa_bet365_check"]!({} as never);
    assert.match(empty.content[0].text, /VERDICT: matches came back with NO quotes at all/);
  });

  test("bet365 check: league absent stops after one request, and failures are named", async () => {
    const absent = fakeMovi({ "/catalog": { ok: true, status: 200, data: { fixtures: [{ league: "UEFA Europa Conference League" }] } } });
    const r = await reg(espnNone, absent.movi)["tkb_europa_bet365_check"]!({} as never);
    assert.equal(absent.calls.length, 1);
    assert.match(r.content[0].text, /VERDICT: NO EUROPA LEAGUE in bet365's catalog/);
    assert.match(r.content[0].text, /UEFA Europa Conference League \(1\)/);
    const catFail = await reg(espnNone, fakeMovi({ "/catalog": { ok: false, status: 401, reason: "MoviOdds HTTP 401." } }, false).movi)["tkb_europa_bet365_check"]!({} as never);
    assert.ok(catFail.isError);
    assert.match(catFail.content[0].text, /Key installed: NO/);
    assert.match(catFail.content[0].text, /Catalog request failed: MoviOdds HTTP 401/);
    const oddsFail = await reg(espnNone, fakeMovi({ "/catalog": catalog, "/odds": { ok: false, status: 403, reason: "MoviOdds HTTP 403: plan." } }).movi)["tkb_europa_bet365_check"]!({} as never);
    assert.ok(oddsFail.isError);
    assert.match(oddsFail.content[0].text, /IS in the catalog as: UEFA Europa League \(1 fixtures\)/);
    const unreadable = await reg(espnNone, fakeMovi({ "/catalog": { ok: true, status: 200, data: { fixtures: [{ name: "A v B", comp: "?" }] } } }).movi)["tkb_europa_bet365_check"]!({} as never);
    assert.match(unreadable.content[0].text, /no league name could be read.*First fixture keys: name, comp/);
  });

  test("bet365 check: an explicit league name is matched exactly", async () => {
    const m = fakeMovi({ "/catalog": catalog, "/odds": board([]) });
    await reg(espnNone, m.movi)["tkb_europa_bet365_check"]!({ league: "uefa europa conference league" } as never);
    assert.equal(m.calls[1]!.params.league, "UEFA Europa Conference League");
  });
});

describe("wiring", () => {
  const idx = readFileSync(join(import.meta.dirname, "..", "src", "index.ts"), "utf8");
  test("the free tools are registered with the ESPN client and the MoviOdds key", () => {
    assert.match(idx, /import \{ registerEuropaFreeTools \} from "\.\/europa\/freeTools\.js";/);
    assert.match(idx, /^\s*registerEuropaFreeTools\(server, espn, new MoviOddsClient\(process\.env\.MOVIODDS_API_KEY\)\);$/m);
  });
  test("src/europa imports nothing from src/tennis", () => {
    for (const f of ["europaLines.ts", "tools.ts", "espnEuropaLines.ts", "freeTools.ts"]) {
      assert.doesNotMatch(readFileSync(join(import.meta.dirname, "..", "src", "europa", f), "utf8"), /from "[^"]*tennis\//, f);
    }
  });
});
