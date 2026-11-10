import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  decimalToAmerican,
  parseTennisMatch,
  parseTennisBoard,
  classifyTour,
  isDoubles,
  playerMatches,
  summarizeHistory,
} from "../src/tennis/tennisMoneyline.js";
import { MoviOddsClient, parseRetryAfterSeconds } from "../src/tennis/moviOddsClient.js";
import { registerTennisTools } from "../src/tennis/tools.js";

/**
 * v2.21.0 tennis via MoviOdds. Fixtures follow the provider's documented shapes
 * (openapi Match/Quote, tennis page samples), read 2026-11-10.
 */

const SERVER = "2026-11-10T18:00:00Z";
const q = (sel: string, label: string, dec: number, extra: Record<string, unknown> = {}) => ({
  fixture_id: "202282425",
  group_id: "83",
  group_name: "To Win Match",
  market_id: "500",
  sel_id: sel,
  label,
  odds_dec: dec,
  odds_frac: "x",
  ts: "2026-11-10T17:50:00Z",
  ...extra,
});
const match = (over: Record<string, unknown> = {}) => ({
  id: "202282425",
  sport: "tennis",
  home: "Jannik Sinner",
  away: "Carlos Alcaraz",
  league: "ATP Finals",
  kickoff_utc: "2026-11-10T20:00:00Z",
  in_play: false,
  market_count: 1,
  polled_at: "2026-11-10T17:55:00Z",
  quotes: [q("1", "Jannik Sinner", 1.6153846153846154), q("2", "Carlos Alcaraz", 2.3)],
  ...over,
});

describe("price conversion", () => {
  test("decimal to American", () => {
    assert.equal(decimalToAmerican(2.2), 120);
    assert.equal(decimalToAmerican(1.6153846153846154), -163); // exactly 162.5, rounds away from zero
    assert.equal(decimalToAmerican(2.0), 100);
    assert.equal(decimalToAmerican(1.5), -200);
    assert.equal(decimalToAmerican(1.0), null);
    assert.equal(decimalToAmerican(NaN), null);
  });
});

describe("labelling", () => {
  test("a clean match", () => {
    const m = parseTennisMatch(match(), SERVER)!;
    assert.ok(m.priced);
    assert.equal(m.moneyline!.home.player, "Jannik Sinner");
    assert.equal(m.moneyline!.home.americanOdds, "-163");
    assert.equal(m.moneyline!.home.pickLabel, "Jannik Sinner ML (-160)");
    assert.equal(m.moneyline!.away.pickLabel, "Carlos Alcaraz ML (+130)");
    assert.equal(m.moneyline!.favorite, "Jannik Sinner");
    assert.equal(m.tour, "ATP");
    assert.equal(m.priceAgeMinutes, 5);
  });

  test("quote order does not matter: labels decide the side", () => {
    const m = parseTennisMatch(match({ quotes: [q("2", "Carlos Alcaraz", 2.3), q("1", "Jannik Sinner", 1.6153846153846154)] }), SERVER)!;
    assert.equal(m.moneyline!.home.americanOdds, "-163");
    assert.equal(m.moneyline!.away.americanOdds, "+130");
  });

  test("accents and case in labels still map (bet365 vs fixture spelling)", () => {
    const m = parseTennisMatch(match({ home: "Holger Rune", away: "Tomas Machac", quotes: [q("1", "holger rune", 1.8), q("2", "Tomáš Macháč", 2.0)] }), SERVER)!;
    assert.ok(m.priced);
    assert.equal(m.moneyline!.away.player, "Tomas Machac");
  });

  test("doubles pairs", () => {
    const m = parseTennisMatch(
      match({ home: "Pearce/Yamakita", away: "Kamper/Kruger", league: "W15 Nashville WD", quotes: [q("1", "Pearce/Yamakita", 1.9), q("2", "Kamper/Kruger", 1.9)] }),
      SERVER
    )!;
    assert.ok(m.doubles);
    assert.equal(m.tour, "ITF");
    assert.equal(m.moneyline!.favorite, null);
  });
});

describe("withholding", () => {
  const reason = (over: Record<string, unknown>) => parseTennisMatch(match(over), SERVER)!.withheld.join(" ");

  test("a label that is neither player", () => {
    assert.match(reason({ quotes: [q("1", "Jannik Sinner", 1.6), q("2", "Daniil Medvedev", 2.3)] }), /do not map one-to-one/);
  });
  test("both labels the same player", () => {
    assert.match(reason({ quotes: [q("1", "Jannik Sinner", 1.6), q("2", "Jannik Sinner", 2.3)] }), /do not map one-to-one/);
  });
  test("suspended", () => {
    assert.match(reason({ quotes: [q("1", "Jannik Sinner", 1.6, { suspended: true }), q("2", "Carlos Alcaraz", 2.3)] }), /SUSPENDED/);
  });
  test("stale flag", () => {
    assert.match(reason({ group_status: { "83": { polled_at: "x", stale: true } } }), /STALE/);
  });
  test("old price", () => {
    assert.match(reason({ polled_at: "2026-11-10T17:00:00Z" }), /60 minutes old/);
  });
  test("never priced", () => {
    const m = match();
    delete (m as any).polled_at;
    assert.match(parseTennisMatch(m, SERVER)!.withheld.join(" "), /never been priced/);
  });
  test("two markets in the group", () => {
    assert.match(reason({ quotes: [q("1", "Jannik Sinner", 1.6), q("2", "Carlos Alcaraz", 2.3, { market_id: "501" })] }), /2 markets/);
  });
  test("three selections", () => {
    assert.match(reason({ quotes: [q("1", "Jannik Sinner", 1.6), q("2", "Carlos Alcaraz", 2.3), q("3", "Draw", 9)] }), /3 live selections/);
  });
  test("absurd overround", () => {
    assert.match(reason({ quotes: [q("1", "Jannik Sinner", 1.2), q("2", "Carlos Alcaraz", 1.3)] }), /overround/);
  });
  test("wrong group name", () => {
    assert.match(reason({ quotes: [q("1", "Jannik Sinner", 1.6, { group_name: "Set Betting" }), q("2", "Carlos Alcaraz", 2.3, { group_name: "Set Betting" })] }), /not a match-winner/);
  });
  test("no group 83 quotes", () => {
    assert.match(reason({ quotes: [] }), /No match-winner market/);
  });
  test("in play reads group 67, not 83", () => {
    const m = parseTennisMatch(match({ in_play: true, score: "6-4,2-3" }), SERVER)!;
    assert.match(m.withheld.join(" "), /group 67/);
    const live = parseTennisMatch(
      match({ in_play: true, quotes: [q("1", "Jannik Sinner", 1.3, { group_id: "67", group_name: "To Win" }), q("2", "Carlos Alcaraz", 3.5, { group_id: "67", group_name: "To Win" })] }),
      SERVER
    )!;
    assert.ok(live.priced);
    assert.match(live.notes.join(" "), /IN PLAY/);
  });
});

describe("tour heuristic and player matching", () => {
  test("tours", () => {
    assert.equal(classifyTour("Challenger Palermo"), "Challenger");
    assert.equal(classifyTour("WTA Beijing WD"), "WTA");
    assert.equal(classifyTour("W50 Heraklion"), "ITF");
    assert.equal(classifyTour("M15 Monastir"), "ITF");
    assert.equal(classifyTour("UTR Pro Tennis Series"), "UTR");
    assert.equal(classifyTour("Australian Open"), "Other");
    assert.ok(isDoubles("WTA Beijing WD", "A", "B"));
    assert.ok(!isDoubles("ATP Paris", "Jannik Sinner", "Carlos Alcaraz"));
  });
  test("players", () => {
    const m = parseTennisMatch(match(), SERVER)!;
    assert.ok(playerMatches(m, "Sinner"));
    assert.ok(playerMatches(m, "carlos alcaraz"));
    assert.ok(!playerMatches(m, "Alcaraz Garfia"));
    assert.ok(!playerMatches(m, "Medvedev"));
    const bros = parseTennisMatch(match({ home: "Mischa Zverev", away: "Alexander Zverev", quotes: [q("1", "Mischa Zverev", 3.0), q("2", "Alexander Zverev", 1.4)] }), SERVER)!;
    assert.ok(!playerMatches(bros, "Zverev"), "a surname both players share is ambiguous");
    assert.ok(playerMatches(bros, "Alexander Zverev"));
  });
});

describe("board and history", () => {
  test("non-tennis rows are ignored and server_time drives freshness", () => {
    const b = parseTennisBoard({ server_time: SERVER, matches: [match(), { ...match(), id: "9", sport: "soccer" }], match_count: 2, quote_count: 4 });
    assert.equal(b.matches.length, 1);
    assert.equal(b.matches[0]!.priceAgeMinutes, 5);
  });
  test("history open and moves", () => {
    const h = summarizeHistory({ points: [
      { ts: "a", label: "Jannik Sinner", odds_dec: 1.7 },
      { ts: "b", label: "Jannik Sinner", odds_dec: 1.7 },
      { ts: "c", label: "Jannik Sinner", odds_dec: 1.62 },
    ] });
    assert.deepEqual(h.get("Jannik Sinner"), { open: 1.7, latest: 1.62, moves: 1 });
  });
});

describe("client", () => {
  const fakeHttp = (responses: { status: number; data: unknown; headers?: Record<string, string> }[]) => {
    const calls: { path: string; params: unknown }[] = [];
    let i = 0;
    return {
      calls,
      http: {
        get: async (path: string, cfg: { params: unknown }) => {
          calls.push({ path, params: cfg.params });
          const r = responses[Math.min(i++, responses.length - 1)]!;
          return { status: r.status, data: r.data, headers: r.headers ?? {} };
        },
      } as never,
    };
  };
  test("requests sport=tennis, the ML groups and site=com", async () => {
    const f = fakeHttp([{ status: 200, data: { matches: [] } }]);
    const c = new MoviOddsClient("k", async () => {}, f.http);
    const r = await c.tennisBoard({ site: "com" });
    assert.ok(r.ok);
    assert.equal(f.calls[0]!.path, "/odds");
    assert.deepEqual(f.calls[0]!.params, { sport: "tennis", groups: "83,67", site: "com", in_play: undefined });
  });
  test("429 with a short Retry-After is retried once", async () => {
    const waits: number[] = [];
    const f = fakeHttp([{ status: 429, data: "<html>", headers: { "retry-after": "2" } }, { status: 200, data: { matches: [] } }]);
    const c = new MoviOddsClient(undefined, async (ms) => { waits.push(ms); }, f.http);
    const r = await c.tennisBoard({ site: "com" });
    assert.ok(r.ok && r.retried);
    assert.deepEqual(waits, [2000]);
  });
  test("bad key is named, HTML 429 body is not parsed as JSON", async () => {
    const bad = new MoviOddsClient("k", async () => {}, fakeHttp([{ status: 401, data: { error: "invalid or revoked API key" } }]).http);
    const r1 = await bad.tennisBoard({ site: "com" });
    assert.ok(!r1.ok && /MOVIODDS_API_KEY/.test(r1.reason));
    const forbidden = new MoviOddsClient("k", async () => {}, fakeHttp([{ status: 403, data: { error: "invalid or revoked API key" } }]).http);
    const r3 = await forbidden.tennisBoard({ site: "com" });
    assert.ok(!r3.ok && /MOVIODDS_API_KEY/.test(r3.reason), "the error text alone names the key problem");
    const rl = new MoviOddsClient(undefined, async () => {}, fakeHttp([{ status: 429, data: "<html>", headers: { "retry-after": "60" } }]).http);
    const r2 = await rl.tennisBoard({ site: "com" });
    assert.ok(!r2.ok && /429/.test(r2.reason) && /no key set/.test(r2.reason));
  });
  test("Retry-After parsing", () => {
    assert.equal(parseRetryAfterSeconds("5"), 5);
    assert.equal(parseRetryAfterSeconds(undefined), null);
    assert.equal(parseRetryAfterSeconds("soon"), null);
  });
});

describe("tools", () => {
  const capture = () => {
    const handlers: Record<string, (p: never) => Promise<any>> = {};
    return { server: { registerTool: (n: string, _d: unknown, h: never) => { handlers[n] = h as never; } } as never, handlers };
  };
  const boardClient = (matches: unknown[]) =>
    ({
      tennisBoard: async () => ({ ok: true, status: 200, elapsedMs: 1, retried: false, data: { server_time: SERVER, matches } }),
      history: async () => ({ ok: true, status: 200, elapsedMs: 1, retried: false, data: { points: [{ label: "Jannik Sinner", odds_dec: 1.7 }, { label: "Jannik Sinner", odds_dec: 1.6153846153846154 }] } }),
    }) as never;

  test("tkb_tennis_matches filters doubles and in-play by default and reports counts", async () => {
    const { server, handlers } = capture();
    registerTennisTools(server, boardClient([
      match(),
      match({ id: "2", home: "A/B", away: "C/D", league: "WTA Beijing WD", quotes: [q("1", "A/B", 1.9), q("2", "C/D", 1.9)] }),
      match({ id: "3", in_play: true }),
    ]));
    const r = await handlers["tkb_tennis_matches"]!({ includeDoubles: false, includeInPlay: false, includeUnpriced: false, site: "com", limit: 80 } as never);
    assert.equal(r.structuredContent.pricedCount, 1);
    assert.deepEqual(r.structuredContent.filteredOut, { doubles: 1, "in play": 1 });
    assert.match(r.content[0].text, /Jannik Sinner -160 \/ Carlos Alcaraz \+130/);
  });

  test("tkb_tennis_ml adds movement and refuses an ambiguous player", async () => {
    const { server, handlers } = capture();
    registerTennisTools(server, boardClient([match(), match({ id: "2", away: "Taylor Fritz", quotes: [q("1", "Jannik Sinner", 1.3), q("2", "Taylor Fritz", 3.6)] })]));
    const amb = await handlers["tkb_tennis_ml"]!({ player: "Sinner", includeMovement: true, site: "com" } as never);
    assert.ok(amb.isError);
    const one = await handlers["tkb_tennis_ml"]!({ matchId: "202282425", includeMovement: true, site: "com" } as never);
    assert.match(one.content[0].text, /Jannik Sinner opened -143, now -163 \(1 moves\)/);
  });
});
