import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { parseEuroleagueEvent, parseEuroleagueOdds, euroleagueText, bookStatus, americanPrice, teamMatches, HOUSE_BOOKS } from "../src/euroleague/euroleagueLines.js";
import { registerEuroleagueTools, resolveOddsApiKey, createOddsApiClient, ODDS_API_ENV_NAMES } from "../src/euroleague/tools.js";
import { SPORT_CONFIG } from "../src/constants.js";

/**
 * v2.25.0 EuroLeague basketball game lines from The Odds API, self-contained in
 * src/euroleague/. Fixtures follow the provider's documented response (its EuroLeague
 * page and v4 docs, read 2026-12-10) with oddsFormat=american.
 */

const NOW = Date.parse("2026-12-11T02:00:00Z");
const TIP = "2026-12-11T19:05:00Z";
const UPD = "2026-12-11T01:40:00Z"; // 20 minutes before NOW
type O = Record<string, unknown>;
const mkt = (key: string, outcomes: O[], last_update = UPD): O => ({ key, last_update, outcomes });
const book = (key: string, markets: O[]): O => ({ key, title: key, last_update: UPD, markets });
// Away listed FIRST in every market on purpose: position must never decide the side.
const fullBook = (key: string): O =>
  book(key, [
    mkt("h2h", [{ name: "Hapoel Tel Aviv", price: -210 }, { name: "Maccabi Tel Aviv", price: 172 }]),
    mkt("spreads", [{ name: "Hapoel Tel Aviv", price: -108, point: -5 }, { name: "Maccabi Tel Aviv", price: -112, point: 5 }]),
    mkt("totals", [{ name: "Under", price: -105, point: 181.5 }, { name: "Over", price: -115, point: 181.5 }]),
  ]);
const ev = (bookmakers: O[] = [fullBook("draftkings")], over: O = {}): O => ({
  id: "b09fb33b70c3456bcd7d9c834e1dfb97",
  sport_key: "basketball_euroleague",
  commence_time: TIP,
  home_team: "Maccabi Tel Aviv",
  away_team: "Hapoel Tel Aviv",
  bookmakers,
  ...over,
});

describe("parser", () => {
  test("sides are assigned by team name, prices are house rounded, spread is the home number", () => {
    const g = parseEuroleagueEvent(ev(), NOW)!;
    assert.equal(g.matchup, "Hapoel Tel Aviv at Maccabi Tel Aviv");
    assert.equal(g.state, "PRE_GAME");
    const b = g.books[0]!;
    assert.equal(b.book, "draftkings");
    assert.equal(b.house, true);
    assert.deepEqual(b.moneyline, { home: { americanOdds: "+172", roundedOdds: "+170" }, away: { americanOdds: "-210", roundedOdds: "-210" } });
    assert.equal(b.spread!.line, "+5");
    assert.deepEqual(b.spread!.home, { americanOdds: "-112", roundedOdds: "-110" });
    assert.equal(b.total!.line, "181.5");
    assert.deepEqual(b.total!.over, { americanOdds: "-115", roundedOdds: "-120" });
    assert.equal(b.ageMinutes, 20);
    assert.equal(g.priced, true);
    assert.equal(
      euroleagueText(g),
      "2026-12-11T19:05:00Z | Hapoel Tel Aviv at Maccabi Tel Aviv | id b09fb33b70c3456bcd7d9c834e1dfb97\n" +
        "  draftkings (updated 20 min ago): ML Maccabi Tel Aviv +170 / Hapoel Tel Aviv -210 | Spread Maccabi Tel Aviv +5 (-110) / Hapoel Tel Aviv -5 (-110) | Total 181.5: over -120 / under -110"
    );
  });

  test("a game that has tipped, or has no start time, is withheld whole", () => {
    const live = parseEuroleagueEvent(ev(), Date.parse("2026-12-11T19:30:00Z"))!;
    assert.equal(live.state, "STARTED");
    assert.equal(live.books.length, 0);
    assert.match(live.withheld[0]!, /tipped off/);
    assert.match(parseEuroleagueEvent(ev([fullBook("draftkings")], { commence_time: undefined }), NOW)!.withheld[0]!, /No start time/);
    assert.doesNotMatch(euroleagueText(live), /-210/);
  });

  test("an outcome named for another team is refused, not matched by position", () => {
    const g = parseEuroleagueEvent(ev([book("draftkings", [mkt("h2h", [{ name: "Hapoel Jerusalem", price: -210 }, { name: "Maccabi Tel Aviv", price: 172 }])])]), NOW)!;
    assert.equal(g.books.length, 0);
    assert.equal(g.dropped["moneyline: outcome names do not match the event"], 1);
  });

  test("a third outcome is refused", () => {
    const g = parseEuroleagueEvent(ev([book("draftkings", [mkt("h2h", [{ name: "Hapoel Tel Aviv", price: -210 }, { name: "Maccabi Tel Aviv", price: 172 }, { name: "Draw", price: 1500 }])])]), NOW)!;
    assert.equal(g.dropped["moneyline: 3 outcomes, expected 2"], 1);
    assert.equal(g.priced, false);
  });

  test("decimal or fractional prices are not read as American", () => {
    assert.equal(americanPrice(1.47), null);
    assert.equal(americanPrice(-110), -110);
    assert.equal(americanPrice("-110"), null);
    assert.equal(americanPrice(50), null);
    const g = parseEuroleagueEvent(ev([book("draftkings", [mkt("h2h", [{ name: "Hapoel Tel Aviv", price: 1.47 }, { name: "Maccabi Tel Aviv", price: 2.79 }])])]), NOW)!;
    assert.equal(g.dropped["moneyline: price is not American odds"], 1);
  });

  test("spread must mirror, total must be one number, both need a point", () => {
    const g = parseEuroleagueEvent(
      ev([
        book("draftkings", [
          mkt("spreads", [{ name: "Hapoel Tel Aviv", price: -108, point: -5 }, { name: "Maccabi Tel Aviv", price: -112, point: 4.5 }]),
          mkt("totals", [{ name: "Over", price: -115, point: 181.5 }, { name: "Under", price: -105, point: 180.5 }]),
        ]),
        book("fanduel", [mkt("spreads", [{ name: "Hapoel Tel Aviv", price: -108 }, { name: "Maccabi Tel Aviv", price: -112, point: 5 }]), mkt("totals", [{ name: "Over", price: -115 }, { name: "Under", price: -105 }])]),
      ]),
      NOW
    )!;
    assert.equal(g.books.length, 0);
    assert.equal(g.dropped["spread: points do not mirror"], 1);
    assert.equal(g.dropped["total: over and under points differ"], 1);
    assert.equal(g.dropped["spread: missing point"], 1);
    assert.equal(g.dropped["total: missing point"], 1);
  });

  test("an overround outside 100% to 120% drops the market", () => {
    const g = parseEuroleagueEvent(
      ev([
        book("draftkings", [mkt("h2h", [{ name: "Hapoel Tel Aviv", price: 150 }, { name: "Maccabi Tel Aviv", price: 150 }]), mkt("totals", [{ name: "Over", price: -200 }, { name: "Under", price: -200 }].map((o) => ({ ...o, point: 181.5 })))]),
      ]),
      NOW
    )!;
    assert.equal(g.dropped["moneyline: overround outside 100% to 120%"], 1);
    assert.equal(g.dropped["total: overround outside 100% to 120%"], 1);
  });

  test("a book whose moneyline underdog is laying points loses its spread, keeps the rest", () => {
    const g = parseEuroleagueEvent(
      ev([book("draftkings", [mkt("h2h", [{ name: "Hapoel Tel Aviv", price: -210 }, { name: "Maccabi Tel Aviv", price: 172 }]), mkt("spreads", [{ name: "Hapoel Tel Aviv", price: -110, point: 5 }, { name: "Maccabi Tel Aviv", price: -110, point: -5 }])])]),
      NOW
    )!;
    assert.equal(g.books[0]!.spread, null);
    assert.ok(g.books[0]!.moneyline);
    assert.equal(g.dropped["spread: the moneyline underdog is laying points"], 1);
  });

  test("a market not updated in 12 hours is dropped as stale", () => {
    const g = parseEuroleagueEvent(ev([book("draftkings", [mkt("h2h", [{ name: "Hapoel Tel Aviv", price: -210 }, { name: "Maccabi Tel Aviv", price: 172 }], "2026-12-10T12:00:00Z")])]), NOW)!;
    assert.equal(g.books.length, 0);
    assert.equal(g.dropped["h2h: stale, last updated over 12 hours ago"], 1);
  });

  test("house books first, other books marked as reference, blocked books counted", () => {
    const g = parseEuroleagueEvent(ev([fullBook("pinnacle"), fullBook("betonlineag"), fullBook("polymarket"), fullBook("williamhill_us"), fullBook("fanduel")]), NOW)!;
    assert.deepEqual(g.books.map((b) => [b.book, b.house]), [["fanduel", true], ["caesars", true], ["pinnacle", false]]);
    assert.equal(g.dropped["blocked book (betonlineag)"], 1);
    assert.equal(g.dropped["blocked book (polymarket)"], 1);
    assert.match(euroleagueText(g), /OTHER BOOKS \(not house books, reference only\):\n {4}pinnacle/);
    const onlyOther = parseEuroleagueEvent(ev([fullBook("pinnacle")]), NOW)!;
    assert.equal(onlyOther.priced, false, "a game priced only by non-house books is not publishable");
    assert.match(euroleagueText(onlyOther), /NO HOUSE BOOK has a publishable line/);
  });

  test("book status table", () => {
    assert.deepEqual(bookStatus("williamhill_us"), { status: "house", name: "caesars" });
    assert.equal(bookStatus("bovada").status, "blocked");
    assert.equal(bookStatus("mybookieag").status, "blocked");
    assert.equal(bookStatus("prizepicks").status, "blocked");
    assert.equal(bookStatus("betfair_ex_eu").status, "blocked");
    assert.equal(bookStatus("pinnacle").status, "other");
    assert.equal(HOUSE_BOOKS.length, 8);
  });

  test("events without teams or from another sport are counted as unparsed", () => {
    const r = parseEuroleagueOdds([ev(), { id: "x", home_team: "A" }, ev([], { id: "nba1", sport_key: "basketball_nba" })], NOW);
    assert.equal(r.games.length, 1);
    assert.equal(r.unparsed, 2);
    assert.equal(parseEuroleagueOdds({ message: "nope" }, NOW).games.length, 0);
  });

  test("team filter ignores accents and case", () => {
    const g = parseEuroleagueEvent(ev([fullBook("draftkings")], { home_team: "Žalgiris Kaunas" }), NOW)!;
    assert.ok(teamMatches(g, "zalgiris"));
    assert.ok(teamMatches(g, "HAPOEL"));
    assert.equal(teamMatches(g, "madrid"), false);
  });
});

describe("key handling", () => {
  test("the key is read from the first set name, and only the name is exposed", () => {
    assert.deepEqual(resolveOddsApiKey({ ODDS_API_KEY: " abc " }), { key: "abc", envName: "ODDS_API_KEY" });
    assert.deepEqual(resolveOddsApiKey({ THE_ODDS_API_KEY: "zzz" }), { key: "zzz", envName: "THE_ODDS_API_KEY" });
    assert.deepEqual(resolveOddsApiKey({ ODDS_API_KEY: "  " }), { key: null, envName: null });
    assert.equal(ODDS_API_ENV_NAMES[0], "ODDS_API_KEY");
  });
  test("with no key the client refuses without a network call", async () => {
    const c = createOddsApiClient({});
    assert.equal(c.hasKey, false);
    const r = await c.get("/v4/sports", {});
    assert.equal(r.ok, false);
    assert.match((r as { reason: string }).reason, /Add it in Render as ODDS_API_KEY/);
  });
});

describe("tools", () => {
  const usage = { remaining: 488, used: 12, last: 3 };
  const reg = (answers: Record<string, unknown>, hasKey = true) => {
    const handlers: Record<string, (p: never) => Promise<any>> = {};
    const calls: { path: string; params: Record<string, unknown> }[] = [];
    const api = { hasKey, envName: hasKey ? "ODDS_API_KEY" : null, get: async (path: string, params: Record<string, unknown>) => { calls.push({ path, params }); return answers[path] as never; } };
    registerEuroleagueTools({ registerTool: (n: string, _d: unknown, h: never) => { handlers[n] = h as never; } } as never, api as never, () => NOW);
    return { handlers, calls };
  };
  const ODDS = "/v4/sports/basketball_euroleague/odds";
  const EVENTS = "/v4/sports/basketball_euroleague/events";

  test("lines: one request for the three game markets in American odds, credits reported", async () => {
    const { handlers, calls } = reg({ [ODDS]: { ok: true, status: 200, data: [ev()], usage } });
    const r = await handlers["tkb_euroleague_lines"]!({ date: "2026-12-11" } as never);
    assert.deepEqual(calls, [{ path: ODDS, params: { regions: "us", markets: "h2h,spreads,totals", oddsFormat: "american", dateFormat: "iso", commenceTimeFrom: "2026-12-11T08:00:00Z", commenceTimeTo: "2026-12-12T07:59:59Z" } }]);
    assert.match(r.content[0].text, /regions us: 1 games returned, 1 with a publishable house-book line\. Odds API credits: this call 3, used this month 12, remaining 488\. SGO cost: 0 entities/);
    assert.match(r.content[0].text, /draftkings \(updated 20 min ago\): ML Maccabi Tel Aviv \+170/);
    assert.equal(r.structuredContent.games.length, 1);
  });

  test("lines: default window is the next 4 days, regions and team filter take effect", async () => {
    const { handlers, calls } = reg({ [ODDS]: { ok: true, status: 200, data: [ev()], usage } });
    const r = await handlers["tkb_euroleague_lines"]!({ regions: "us,eu", team: "maccabi" } as never);
    assert.equal(calls[0]!.params.regions, "us,eu");
    assert.equal(calls[0]!.params.commenceTimeFrom, "2026-12-11T02:00:00Z");
    assert.equal(calls[0]!.params.commenceTimeTo, "2026-12-15T02:00:00Z");
    assert.match(r.content[0].text, /1 matching "maccabi"/);
    const miss = await reg({ [ODDS]: { ok: true, status: 200, data: [ev()], usage } }).handlers["tkb_euroleague_lines"]!({ team: "madrid" } as never);
    assert.match(miss.content[0].text, /No game in this window involves "madrid"\. Games returned: Hapoel Tel Aviv at Maccabi Tel Aviv\./);
  });

  test("lines: an empty window, a provider error and a non-list body are each named", async () => {
    const empty = await reg({ [ODDS]: { ok: true, status: 200, data: [], usage: { remaining: 500, used: 0, last: 0 } } }).handlers["tkb_euroleague_lines"]!({} as never);
    assert.match(empty.content[0].text, /No EuroLeague game in this window\. An empty window costs no credits/);
    assert.equal(empty.isError, undefined);
    const bad = await reg({ [ODDS]: { ok: false, status: 401, reason: "The Odds API HTTP 401: Usage quota has been reached.", usage: { remaining: 0, used: 500, last: 0 } } }).handlers["tkb_euroleague_lines"]!({} as never);
    assert.ok(bad.isError);
    assert.match(bad.content[0].text, /EuroLeague lines unavailable: The Odds API HTTP 401.*remaining 0/);
    const odd = await reg({ [ODDS]: { ok: true, status: 200, data: { message: "hi" }, usage } }).handlers["tkb_euroleague_lines"]!({} as never);
    assert.ok(odd.isError);
    assert.match(odd.content[0].text, /not a list of games/);
  });

  test("lines: a tipped game is listed as withheld with no prices", async () => {
    const r = await reg({ [ODDS]: { ok: true, status: 200, data: [ev([fullBook("draftkings")], { commence_time: "2026-12-11T01:00:00Z" })], usage } }).handlers["tkb_euroleague_lines"]!({ startsAfter: "2026-12-11T00:00:00Z" } as never);
    assert.match(r.content[0].text, /0 with a publishable house-book line/);
    assert.match(r.content[0].text, /WITHHELD: The game has tipped off/);
    assert.doesNotMatch(r.content[0].text, /\+170/);
  });

  test("check: free endpoints only, verdict, next games, credits, and never the key", async () => {
    const { handlers, calls } = reg({
      "/v4/sports": { ok: true, status: 200, data: [{ key: "basketball_nba", active: true }, { key: "basketball_euroleague", title: "Basketball Euroleague", active: true }], usage: { remaining: 500, used: 0, last: 0 } },
      [EVENTS]: { ok: true, status: 200, data: [{ commence_time: TIP, home_team: "Maccabi Tel Aviv", away_team: "Hapoel Tel Aviv" }], usage: { remaining: 500, used: 0, last: 0 } },
    });
    const r = await handlers["tkb_euroleague_check"]!({} as never);
    assert.deepEqual(calls.map((c) => c.path), ["/v4/sports", EVENTS]);
    assert.match(r.content[0].text, /Key: set in ODDS_API_KEY\. Cost: 0 credits/);
    assert.match(r.content[0].text, /VERDICT: WORKING\. Key accepted\. EuroLeague listed as "Basketball Euroleague", in season: yes/);
    assert.match(r.content[0].text, /Upcoming games the provider lists: 1\.\nNext: 2026-12-11T19:05:00Z Hapoel Tel Aviv at Maccabi Tel Aviv/);
    assert.match(r.content[0].text, /remaining 500/);
  });

  test("check: no key, a refused key and a missing league are each named", async () => {
    const none = reg({}, false);
    const r1 = await none.handlers["tkb_euroleague_check"]!({} as never);
    assert.ok(r1.isError);
    assert.equal(none.calls.length, 0);
    assert.match(r1.content[0].text, /Key: NOT SET/);
    const refused = await reg({ "/v4/sports": { ok: false, status: 401, reason: "The Odds API HTTP 401: API key is not valid." } }).handlers["tkb_euroleague_check"]!({} as never);
    assert.ok(refused.isError);
    assert.match(refused.content[0].text, /sports list request failed: The Odds API HTTP 401/);
    const missing = await reg({ "/v4/sports": { ok: true, status: 200, data: [{ key: "basketball_nba" }], usage } }).handlers["tkb_euroleague_check"]!({} as never);
    assert.match(missing.content[0].text, /Key accepted, but the provider's sports list has no basketball_euroleague/);
  });
});

describe("wiring and isolation", () => {
  const root = join(import.meta.dirname, "..");
  const read = (p: string) => readFileSync(join(root, p), "utf8");
  const walk = (dir: string): string[] =>
    readdirSync(join(root, dir)).flatMap((f) => {
      const rel = join(dir, f);
      return statSync(join(root, rel)).isDirectory() ? walk(rel) : rel.endsWith(".ts") ? [rel] : [];
    });
  test("registered in src/index.ts from the server's environment", () => {
    assert.match(read("src/index.ts"), /^\s*registerEuroleagueTools\(server, createOddsApiClient\(process\.env\)\);$/m);
  });
  test("EuroLeague is not a sport code and nothing else imports the folder", () => {
    assert.equal(Object.keys(SPORT_CONFIG).length, 12);
    assert.deepEqual(walk("src").filter((f) => !f.startsWith(join("src", "euroleague")) && /from "[^"]*euroleague\//.test(read(f))), [join("src", "index.ts")]);
  });
  test("the key is sent in a header and never placed in a URL or a message", () => {
    const src = read("src/euroleague/tools.ts");
    assert.match(src, /"x-api-key": key/);
    assert.doesNotMatch(src, /apiKey=/);
    assert.doesNotMatch(src, /\$\{key\}/);
  });
});
