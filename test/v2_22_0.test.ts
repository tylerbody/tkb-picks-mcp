import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import {
  EUROPA_LEAGUE_ID,
  MATCH_LINE_ODD_IDS,
  DEFAULT_BOOK_ORDER,
  parseAmerican,
  buildMarket,
  parseEuropaMatch,
  matchState,
  booksSeen,
  nameContains,
  matchLinesText,
  propText,
} from "../src/europa/europaLines.js";
import { registerEuropaTools } from "../src/europa/tools.js";
import { SPORT_CONFIG } from "../src/constants.js";
import { parseOddID } from "../src/services/oddIdParser.js";
import type { SGOEvent, SGOOdd } from "../src/types.js";

/**
 * v2.22.0 UEFA Europa League, self-contained in src/europa/.
 *
 * Fixtures follow the soccer shapes this connector already measured on EPL and UCL
 * (match lines on `reg`, player props on `game`, `points` is goals) and SGO's documented
 * oddID form. The league itself had not been seen on the account at build time, which
 * is why the parser classifies what an event carries and these tests feed it odd
 * shapes it must refuse.
 */

const NOW = Date.parse("2026-12-09T20:00:00Z");
const KICKOFF = "2026-12-10T17:45:00Z";

type Book = { odds: string; spread?: string; overUnder?: string; available?: boolean };
const odd = (oddID: string, byBookmaker: Record<string, Book>, extra: Partial<SGOOdd> = {}): SGOOdd => {
  const p = oddID.split("-");
  return { oddID, statID: p[0]!, byBookmaker, ...extra } as SGOOdd;
};
const event = (odds: SGOOdd[], over: Record<string, unknown> = {}): SGOEvent =>
  ({
    eventID: "EV1",
    leagueID: EUROPA_LEAGUE_ID,
    sportID: "SOCCER",
    status: { startsAt: KICKOFF, started: false, completed: false, live: false },
    teams: {
      home: { teamID: "ROMA_UEL", names: { long: "AS Roma" } },
      away: { teamID: "AJAX_UEL", names: { long: "Ajax" } },
    },
    players: {
      PAULO_DYBALA_1_UEL: { playerID: "PAULO_DYBALA_1_UEL", name: "Paulo Dybala", teamID: "ROMA_UEL" },
      WOUT_WEGHORST_1_UEL: { playerID: "WOUT_WEGHORST_1_UEL", name: "Wout Weghorst", teamID: "AJAX_UEL" },
    },
    odds: Object.fromEntries(odds.map((o) => [o.oddID, o])),
    ...over,
  }) as unknown as SGOEvent;

const threeWay = (books: Record<string, [string, string, string]>) => [
  odd("points-home-reg-ml3way-home", Object.fromEntries(Object.entries(books).map(([b, v]) => [b, { odds: v[0], available: true }]))),
  odd("points-all-reg-ml3way-draw", Object.fromEntries(Object.entries(books).map(([b, v]) => [b, { odds: v[1], available: true }]))),
  odd("points-away-reg-ml3way-away", Object.fromEntries(Object.entries(books).map(([b, v]) => [b, { odds: v[2], available: true }]))),
];

describe("prices", () => {
  test("parseAmerican accepts real American odds only", () => {
    assert.equal(parseAmerican("-136"), -136);
    assert.equal(parseAmerican("+275"), 275);
    assert.equal(parseAmerican(150), 150);
    assert.equal(parseAmerican("-50"), null, "inside +/-100 is not an American price");
    assert.equal(parseAmerican("1.91"), null, "a decimal price is not silently read as American");
    assert.equal(parseAmerican("abc"), null);
    assert.equal(parseAmerican("150.5"), null, "a fractional value is not truncated into a price");
    assert.equal(parseAmerican("-110abc"), null);
    assert.equal(parseAmerican(undefined), null);
  });
});

describe("three-way moneyline labelling", () => {
  test("a clean match: every side from one book, house rounded", () => {
    const m = parseEuropaMatch(event(threeWay({ draftkings: ["+136", "+245", "+195"], fanduel: ["+140", "+240", "+190"] })), { now: NOW });
    assert.equal(m.matchup, "AS Roma vs Ajax");
    assert.equal(m.state, "PRE_MATCH");
    assert.ok(m.threeWay!.priced);
    const dk = m.threeWay!.books[0]!;
    assert.equal(dk.book, "draftkings", "primary is the first complete book in the default order");
    assert.deepEqual(dk.sides.home, { americanOdds: "+136", roundedOdds: "+140" });
    assert.deepEqual(dk.sides.draw, { americanOdds: "+245", roundedOdds: "+250" });
    assert.deepEqual(dk.sides.away, { americanOdds: "+195", roundedOdds: "+200" });
    assert.equal(dk.line, null);
    assert.equal(m.threeWay!.books.length, 2);
    assert.match(matchLinesText(m)[0]!, /home = AS Roma, away = Ajax\): draftkings: home \+140 \/ draw \+250 \/ away \+200/);
  });

  test("sides from different books are NEVER combined into one market", () => {
    const m = parseEuropaMatch(
      event([
        odd("points-home-reg-ml3way-home", { draftkings: { odds: "+136" } }),
        odd("points-all-reg-ml3way-draw", { fanduel: { odds: "+245" } }),
        odd("points-away-reg-ml3way-away", { fanduel: { odds: "+195" } }),
      ]),
      { now: NOW }
    );
    assert.equal(m.threeWay!.priced, false);
    assert.match(m.threeWay!.withheld.join(" "), /incomplete at one book/);
  });

  test("an oddID whose entity and side disagree is dropped, not relabelled", () => {
    const m = parseEuropaMatch(
      event([
        odd("points-away-reg-ml3way-home", { draftkings: { odds: "+136" } }),
        odd("points-all-reg-ml3way-draw", { draftkings: { odds: "+245" } }),
        odd("points-away-reg-ml3way-away", { draftkings: { odds: "+195" } }),
      ]),
      { now: NOW }
    );
    assert.equal(m.dropped["entity and side disagree"], 1);
    assert.equal(m.threeWay!.priced, false, "the home side is missing, so the market is withheld");
  });

  test("a draw price on a team entity is not accepted as the draw", () => {
    const m = parseEuropaMatch(event([odd("points-home-reg-ml3way-draw", { draftkings: { odds: "+245" } })]), { now: NOW });
    assert.equal(m.dropped["entity and side disagree"], 1);
    assert.equal(m.threeWay, null);
  });

  test("double chance sides are counted, never shown as a moneyline", () => {
    const m = parseEuropaMatch(event([...threeWay({ draftkings: ["+136", "+245", "+195"] }), odd("points-home-reg-ml3way-home+draw", { draftkings: { odds: "-250" } })]), { now: NOW });
    assert.equal(m.dropped["three-way combination side (double chance), not shown"], 1);
    assert.deepEqual(Object.keys(m.threeWay!.books[0]!.sides).sort(), ["away", "draw", "home"]);
  });

  test("an overround outside 100% to 125% withholds the book", () => {
    const low = parseEuropaMatch(event(threeWay({ draftkings: ["+300", "+300", "+300"] })), { now: NOW });
    assert.equal(low.threeWay!.priced, false);
    assert.match(low.threeWay!.withheld.join(" "), /overround 75\.0% outside/);
    const high = parseEuropaMatch(event(threeWay({ draftkings: ["-200", "-200", "-200"] })), { now: NOW });
    assert.equal(high.threeWay!.priced, false);
  });

  test("an entry flagged unavailable is not a price", () => {
    const o = threeWay({ draftkings: ["+136", "+245", "+195"] });
    o[1]!.byBookmaker!.draftkings!.available = false;
    const m = parseEuropaMatch(event(o), { now: NOW });
    assert.equal(m.threeWay!.priced, false);
    assert.match(m.threeWay!.withheld.join(" "), /flagged unavailable/);
  });

  test("a book outside the allowed list is ignored, and a blocked book stays blocked even when allowed", () => {
    const m = parseEuropaMatch(event(threeWay({ bet365: ["+136", "+245", "+195"] })), { now: NOW });
    assert.equal(m.threeWay!.priced, false);
    assert.match(m.threeWay!.withheld.join(" "), /no allowed sportsbook/);
    const blocked = parseEuropaMatch(event(threeWay({ underdog: ["+136", "+245", "+195"] })), { now: NOW, allowed: ["underdog"] });
    assert.equal(blocked.threeWay!.priced, false);
    assert.match(blocked.threeWay!.withheld.join(" "), /blocked book/);
  });

  test("a cancelled market is dropped and counted", () => {
    const o = threeWay({ draftkings: ["+136", "+245", "+195"] });
    o[0]!.cancelled = true;
    const m = parseEuropaMatch(event(o), { now: NOW });
    assert.equal(m.dropped["market cancelled"], 1);
    assert.equal(m.threeWay!.priced, false);
  });

  test("bookOdds and fairOdds are never read as a price", () => {
    const m = parseEuropaMatch(
      event([
        odd("points-home-reg-ml3way-home", {}, { bookOdds: "+136", fairOdds: "+140" }),
        odd("points-all-reg-ml3way-draw", {}, { bookOdds: "+245", fairOdds: "+250" }),
        odd("points-away-reg-ml3way-away", {}, { bookOdds: "+195", fairOdds: "+200" }),
      ]),
      { now: NOW }
    );
    assert.equal(m.threeWay!.priced, false);
  });
});

describe("spread, total, two-way, team totals, both teams to score", () => {
  test("total needs one number on both sides at the same book", () => {
    const ok = parseEuropaMatch(
      event([odd("points-all-reg-ou-over", { fanduel: { odds: "-115", overUnder: "2.5" } }), odd("points-all-reg-ou-under", { fanduel: { odds: "-105", overUnder: "2.5" } })]),
      { now: NOW }
    );
    assert.equal(ok.total!.books[0]!.line, "2.5");
    assert.deepEqual(ok.total!.books[0]!.sides.over, { americanOdds: "-115", roundedOdds: "-120" });
    const split = parseEuropaMatch(
      event([odd("points-all-reg-ou-over", { fanduel: { odds: "-115", overUnder: "2.5" } }), odd("points-all-reg-ou-under", { fanduel: { odds: "-105", overUnder: "3.5" } })]),
      { now: NOW }
    );
    assert.equal(split.total!.priced, false);
    assert.match(split.total!.withheld.join(" "), /different numbers/);
    const noLine = parseEuropaMatch(event([odd("points-all-reg-ou-over", { fanduel: { odds: "-115" } }), odd("points-all-reg-ou-under", { fanduel: { odds: "-105" } })]), { now: NOW });
    assert.match(noLine.total!.withheld.join(" "), /price with no line/);
  });

  test("spread needs mirrored numbers and is labelled with the HOME side's number", () => {
    const ok = parseEuropaMatch(
      event([odd("points-home-reg-sp-home", { betmgm: { odds: "-110", spread: "-0.5" } }), odd("points-away-reg-sp-away", { betmgm: { odds: "-110", spread: "+0.5" } })]),
      { now: NOW }
    );
    assert.equal(ok.spread!.books[0]!.line, "-0.5");
    assert.match(matchLinesText(ok).join("\n"), /number is AS Roma's\): betmgm -0\.5: home -110 \/ away -110/);
    const bad = parseEuropaMatch(
      event([odd("points-home-reg-sp-home", { betmgm: { odds: "-110", spread: "-0.5" } }), odd("points-away-reg-sp-away", { betmgm: { odds: "-110", spread: "+1.5" } })]),
      { now: NOW }
    );
    assert.equal(bad.spread!.priced, false);
    assert.match(bad.spread!.withheld.join(" "), /do not mirror/);
  });

  test("two-way moneyline is kept separate from the three-way and says the draw rule is unknown", () => {
    const m = parseEuropaMatch(event([odd("points-home-reg-ml-home", { caesars: { odds: "-140" } }), odd("points-away-reg-ml-away", { caesars: { odds: "+115" } })]), { now: NOW });
    assert.ok(m.twoWay!.priced);
    assert.equal(m.threeWay, null);
    assert.match(matchLinesText(m)[1]!, /draw handling NOT stated by SGO\): caesars: home -140 \/ away \+120/);
  });

  test("a two-way or spread oddID whose entity and side disagree is dropped", () => {
    const m = parseEuropaMatch(
      event([
        odd("points-away-reg-ml-home", { caesars: { odds: "-140" } }),
        odd("points-away-reg-ml-away", { caesars: { odds: "+115" } }),
        odd("points-home-reg-sp-away", { caesars: { odds: "-110", spread: "+0.5" } }),
        odd("points-home-reg-sp-home", { caesars: { odds: "-110", spread: "-0.5" } }),
      ]),
      { now: NOW }
    );
    assert.equal(m.dropped["entity and side disagree"], 2);
    assert.equal(m.twoWay!.priced, false);
    assert.equal(m.spread!.priced, false);
  });

  test("team totals go to the right team and both teams to score is read", () => {
    const m = parseEuropaMatch(
      event([
        odd("points-home-reg-ou-over", { draftkings: { odds: "-130", overUnder: "1.5" } }),
        odd("points-home-reg-ou-under", { draftkings: { odds: "+100", overUnder: "1.5" } }),
        odd("points-away-reg-ou-over", { draftkings: { odds: "+120", overUnder: "1.5" } }),
        odd("points-away-reg-ou-under", { draftkings: { odds: "-150", overUnder: "1.5" } }),
        odd("bothTeamsScored-all-reg-yn-yes", { draftkings: { odds: "-135" } }),
        odd("bothTeamsScored-all-reg-yn-no", { draftkings: { odds: "+105" } }),
      ]),
      { now: NOW }
    );
    assert.equal(m.teamTotals.home!.books[0]!.sides.over!.americanOdds, "-130");
    assert.equal(m.teamTotals.away!.books[0]!.sides.over!.americanOdds, "+120");
    assert.equal(m.total, null, "a team total is never read as the match total");
    assert.equal(m.bothTeamsToScore!.books[0]!.sides.yes!.americanOdds, "-135");
    const txt = matchLinesText(m).join("\n");
    assert.match(txt, /AS Roma team total: draftkings 1\.5: over -130/);
    assert.match(txt, /Ajax team total: draftkings 1\.5: over \+120/);
  });

  test("match lines on another period and other team markets are counted, not shown", () => {
    const m = parseEuropaMatch(event([odd("points-home-1h-ml3way-home", { draftkings: { odds: "+200" } }), odd("corners-all-reg-ou-over", { draftkings: { odds: "-110", overUnder: "9.5" } })]), { now: NOW });
    assert.equal(m.threeWay, null);
    assert.equal(m.dropped["other team market (points, 1h, ml3way)"], 1);
    assert.equal(m.dropped["other team market (corners, reg, ou)"], 1);
  });
});

describe("match state and missing names", () => {
  test("a started, finished or cancelled match is withheld", () => {
    const o = threeWay({ draftkings: ["+136", "+245", "+195"] });
    const started = parseEuropaMatch(event(o, { status: { startsAt: KICKOFF, started: true, live: true, displayShort: "1st" } }), { now: NOW });
    assert.equal(started.state, "STARTED");
    assert.equal(started.threeWay, null);
    assert.match(started.withheld.join(" "), /has started \(1st\)/);
    const final = parseEuropaMatch(event(o, { status: { startsAt: KICKOFF, completed: true, displayShort: "FT" } }), { now: NOW });
    assert.equal(final.state, "FINAL");
    assert.match(final.withheld.join(" "), /has finished/);
    const canc = parseEuropaMatch(event(o, { status: { startsAt: KICKOFF, cancelled: true } }), { now: NOW });
    assert.equal(canc.state, "CANCELLED");
    assert.equal(canc.threeWay, null);
  });

  test("kickoff in the past counts as started even when the flags are silent", () => {
    assert.equal(matchState(event([]), Date.parse("2026-12-10T18:00:00Z")).state, "STARTED");
    assert.equal(matchState(event([]), NOW).state, "PRE_MATCH");
  });

  test("ignoreStatus exists for the access check only and still reads the markets", () => {
    const m = parseEuropaMatch(event(threeWay({ draftkings: ["+136", "+245", "+195"] }), { status: { startsAt: KICKOFF, completed: true } }), { now: NOW, ignoreStatus: true });
    assert.equal(m.state, "FINAL");
    assert.ok(m.threeWay!.priced);
  });

  test("a missing team name withholds everything", () => {
    const m = parseEuropaMatch(event(threeWay({ draftkings: ["+136", "+245", "+195"] }), { teams: { home: { teamID: "ROMA_UEL", names: {} }, away: { teamID: "AJAX_UEL", names: { long: "Ajax" } } } }), { now: NOW });
    assert.equal(m.threeWay, null);
    assert.match(m.withheld.join(" "), /team name is missing/);
  });
});

describe("player props", () => {
  const props = [
    odd("shots_onGoal-PAULO_DYBALA_1_UEL-game-ou-over", { draftkings: { odds: "-125", overUnder: "1.5" }, fanduel: { odds: "+105", overUnder: "1.5" } }),
    odd("shots_onGoal-PAULO_DYBALA_1_UEL-game-ou-under", { draftkings: { odds: "-105", overUnder: "1.5" }, fanduel: { odds: "-135", overUnder: "1.5" } }),
    odd("points-WOUT_WEGHORST_1_UEL-game-yn-yes", { fanduel: { odds: "+210" } }),
  ];

  test("a row names the player, his team, the market, the book, the number and both prices", () => {
    const m = parseEuropaMatch(event(props), { now: NOW, wantProps: true });
    assert.equal(m.props.length, 2);
    const d = m.props.find((r) => r.player === "Paulo Dybala")!;
    assert.equal(d.team, "AS Roma");
    assert.equal(d.market, "Shots On Target");
    assert.equal(d.books[0]!.book, "draftkings");
    assert.equal(d.books[0]!.line, "1.5");
    assert.equal(propText(d), "Paulo Dybala (AS Roma) | Shots On Target | draftkings 1.5: over -130 / under -110 | fanduel 1.5: over +110 / under -140");
  });

  test("a one-sided yes price is shown and marked, with no overround claimed", () => {
    const m = parseEuropaMatch(event(props), { now: NOW, wantProps: true });
    const w = m.props.find((r) => r.player === "Wout Weghorst")!;
    assert.equal(w.market, "Anytime Goalscorer");
    assert.equal(w.team, "Ajax");
    assert.equal(w.books[0]!.oneSided, true);
    assert.equal(w.books[0]!.overroundPct, null);
    assert.match(propText(w), /fanduel: yes \+210 \[ONE-SIDED\]/);
  });

  test("a player with no name on the event is dropped and counted, never named from the ID", () => {
    const m = parseEuropaMatch(event([odd("shots-GHOST_PLAYER_1_UEL-game-ou-over", { draftkings: { odds: "-110", overUnder: "2.5" } }), odd("shots-GHOST_PLAYER_1_UEL-game-ou-under", { draftkings: { odds: "-110", overUnder: "2.5" } })]), { now: NOW, wantProps: true });
    assert.equal(m.props.length, 0);
    assert.equal(m.dropped["player market with no player name on the event"], 2);
  });

  test("a statID outside the soccer catalog is counted under its own name, not shown", () => {
    const m = parseEuropaMatch(event([odd("crosses-PAULO_DYBALA_1_UEL-game-ou-over", { draftkings: { odds: "-110", overUnder: "2.5" } })]), { now: NOW, wantProps: true });
    assert.equal(m.props.length, 0);
    assert.deepEqual(m.statIDsNotInCatalog, { "crosses (ou)": 1 });
  });

  test("props on another period, with split numbers, or not requested are counted", () => {
    const half = parseEuropaMatch(event([odd("shots-PAULO_DYBALA_1_UEL-1h-ou-over", { draftkings: { odds: "-110", overUnder: "0.5" } })]), { now: NOW, wantProps: true });
    assert.equal(half.dropped["player market on period 1h"], 1);
    const split = parseEuropaMatch(
      event([odd("shots-PAULO_DYBALA_1_UEL-game-ou-over", { draftkings: { odds: "-110", overUnder: "2.5" } }), odd("shots-PAULO_DYBALA_1_UEL-game-ou-under", { draftkings: { odds: "-110", overUnder: "3.5" } })]),
      { now: NOW, wantProps: true }
    );
    assert.equal(split.props.length, 0);
    assert.equal(split.dropped["player market with no complete price at an allowed book"], 2);
    const off = parseEuropaMatch(event(props), { now: NOW });
    assert.equal(off.props.length, 0);
    assert.equal(off.dropped["player market (props not requested)"], 3);
  });

  test("a player on neither team keeps his row with no team claimed", () => {
    const m = parseEuropaMatch(event(props, { players: { PAULO_DYBALA_1_UEL: { playerID: "PAULO_DYBALA_1_UEL", name: "Paulo Dybala", teamID: "SOMEWHERE_ELSE" } } }), { now: NOW, wantProps: true });
    assert.equal(m.props[0]!.team, null);
    assert.match(propText(m.props[0]!), /Paulo Dybala \(team \?\)/);
  });
});

describe("helpers", () => {
  test("every oddID in the slate filter parses and lands in a shown market", () => {
    for (const id of MATCH_LINE_ODD_IDS) assert.ok(parseOddID(id), id);
    const m = parseEuropaMatch(event(MATCH_LINE_ODD_IDS.map((id) => odd(id, { draftkings: { odds: "-110", spread: id.includes("home") ? "-0.5" : "+0.5", overUnder: "2.5" } }))), { now: NOW });
    assert.deepEqual(m.dropped, {}, "the filter asks only for markets the parser shows");
    assert.ok(m.threeWay && m.twoWay && m.spread && m.total);
  });

  test("buildMarket one-sided needs a line when the market has one", () => {
    const m = buildMarket({ over: odd("shots-X-game-ou-over", { draftkings: { odds: "-110" } }), under: undefined }, { lineRule: "same", allowed: ["draftkings"], allowOneSided: true });
    assert.equal(m.priced, false);
    assert.match(m.withheld.join(" "), /price with no line/);
  });

  test("booksSeen counts every bookmaker key and flags blocked and non-default", () => {
    const seen = booksSeen(event(threeWay({ draftkings: ["+136", "+245", "+195"], bet365: ["+136", "+245", "+195"], underdog: ["+100", "+100", "+100"] })));
    assert.deepEqual(seen.find((b) => b.book === "draftkings"), { book: "draftkings", odds: 3, blocked: false, inDefault: true });
    assert.equal(seen.find((b) => b.book === "bet365")!.inDefault, false);
    assert.equal(seen.find((b) => b.book === "underdog")!.blocked, true);
  });

  test("name filter ignores accents and case", () => {
    assert.ok(nameContains("Bodø/Glimt", "bodo"));
    assert.ok(nameContains("AS Roma", "ROMA"));
    assert.equal(nameContains("Ajax", "roma"), false);
    assert.equal(nameContains(null, "roma"), false);
  });

  test("default book order is the connector's default list", () => {
    assert.deepEqual(DEFAULT_BOOK_ORDER.slice(0, 2), ["draftkings", "fanduel"]);
    assert.equal(DEFAULT_BOOK_ORDER.length, 8);
  });
});

describe("tools", () => {
  const capture = () => {
    const handlers: Record<string, (p: never) => Promise<any>> = {};
    return { server: { registerTool: (n: string, _d: unknown, h: never) => { handlers[n] = h as never; } } as never, handlers };
  };
  const fakeSgo = (pages: unknown[]) => {
    const calls: Record<string, unknown>[] = [];
    let i = 0;
    return {
      calls,
      sgo: { getEvents: async (p: Record<string, unknown>) => { calls.push(p); return (pages[Math.min(i++, pages.length - 1)] ?? { data: [] }) as never; } } as never,
    };
  };
  const full = () =>
    event([
      ...threeWay({ draftkings: ["+136", "+245", "+195"] }),
      odd("points-all-reg-ou-over", { draftkings: { odds: "-115", overUnder: "2.5" } }),
      odd("points-all-reg-ou-under", { draftkings: { odds: "-105", overUnder: "2.5" } }),
      odd("shots_onGoal-PAULO_DYBALA_1_UEL-game-ou-over", { draftkings: { odds: "-125", overUnder: "1.5" } }),
      odd("shots_onGoal-PAULO_DYBALA_1_UEL-game-ou-under", { draftkings: { odds: "-105", overUnder: "1.5" } }),
      odd("shots-PAULO_DYBALA_1_UEL-game-ou-over", { draftkings: { odds: "-120", overUnder: "2.5" } }),
      odd("shots-PAULO_DYBALA_1_UEL-game-ou-under", { draftkings: { odds: "-110", overUnder: "2.5" } }),
      odd("points-WOUT_WEGHORST_1_UEL-game-yn-yes", { draftkings: { odds: "+210" } }),
    ]);
  const reg = (pages: unknown[]) => {
    const { server, handlers } = capture();
    const f = fakeSgo(pages);
    registerEuropaTools(server, f.sgo, () => NOW);
    return { handlers, calls: f.calls };
  };

  test("three tools are registered under their names", () => {
    assert.deepEqual(Object.keys(reg([]).handlers).sort(), ["tkb_europa_check", "tkb_europa_matches", "tkb_europa_odds"]);
  });

  test("check: one request when a match is upcoming, and it asks for exactly one event", async () => {
    const { handlers, calls } = reg([{ data: [full()] }]);
    const r = await handlers["tkb_europa_check"]!({} as never);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.leagueID, "UEFA_EUROPA_LEAGUE");
    assert.equal(calls[0]!.limit, 1);
    assert.equal(calls[0]!.oddIDs, undefined, "no market filter, so an unpriced match still proves access");
    assert.equal(calls[0]!.startsAfter, "2026-12-09T20:00:00.000Z");
    assert.match(r.content[0].text, /VERDICT: REACHABLE/);
    assert.match(r.content[0].text, /about 1 entity/);
    assert.match(r.content[0].text, /3-way ML PRICED, 2-way ML absent, spread absent, total PRICED/);
    assert.match(r.content[0].text, /Player props at the default books: 3 rows across 2 players/);
    assert.equal(r.structuredContent.reachable, true);
  });

  test("check: empty forward window looks backward once, and two empties is a named verdict, not an error", async () => {
    const back = reg([{ data: [] }, { data: [full()] }]);
    const r1 = await back.handlers["tkb_europa_check"]!({} as never);
    assert.equal(back.calls.length, 2);
    assert.equal(back.calls[1]!.startsBefore, "2026-12-09T20:00:00.000Z");
    assert.match(r1.content[0].text, /REACHABLE.*last 45 days; nothing upcoming/);
    assert.match(r1.content[0].text, /about 2 entities/);

    const none = reg([{ data: [], notice: "Your plan does not include this league." }]);
    const r2 = await none.handlers["tkb_europa_check"]!({} as never);
    assert.equal(none.calls.length, 2);
    assert.equal(r2.isError, undefined);
    assert.match(r2.content[0].text, /VERDICT: NOTHING RETURNED/);
    assert.match(r2.content[0].text, /SGO NOTICE: Your plan does not include this league\./);
    assert.equal(r2.structuredContent.reachable, false);
  });

  test("check: an event from another league is not counted as access", async () => {
    const { handlers } = reg([{ data: [event([], { leagueID: "EPL" })] }]);
    const r = await handlers["tkb_europa_check"]!({} as never);
    assert.match(r.content[0].text, /VERDICT: UNEXPECTED/);
    assert.equal(r.structuredContent.reachable, false);
  });

  test("check: a finished sample reports coverage and says its prices are not publishable", async () => {
    const { handlers } = reg([{ data: [] }, { data: [event(full().odds ? Object.values(full().odds!) : [], { status: { startsAt: "2026-11-26T17:45:00Z", completed: true, displayShort: "FT" } })] }]);
    const r = await handlers["tkb_europa_check"]!({} as never);
    assert.match(r.content[0].text, /state FINAL \(FT\)/);
    assert.match(r.content[0].text, /its prices are not publishable/);
  });

  test("matches: narrowed to match lines at the default books, by Pacific day", async () => {
    const { handlers, calls } = reg([{ data: [full(), event(threeWay({ fanduel: ["-150", "+280", "+400"] }), { eventID: "EV2", teams: { home: { teamID: "A", names: { long: "Bodø/Glimt" } }, away: { teamID: "B", names: { long: "Lyon" } } } })] }]);
    const r = await handlers["tkb_europa_matches"]!({ date: "2026-12-10" } as never);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.leagueID, "UEFA_EUROPA_LEAGUE");
    assert.equal(calls[0]!.oddIDs, MATCH_LINE_ODD_IDS.join(","));
    assert.equal(calls[0]!.bookmakerID, DEFAULT_BOOK_ORDER.join(","));
    assert.equal(calls[0]!.startsAfter, "2026-12-10T08:00:00.000Z", "midnight Pacific in December is 08:00 UTC");
    assert.equal(calls[0]!.limit, 40);
    assert.match(r.content[0].text, /2 matches returned, 2 with a publishable match line\. SGO cost: about 2 entities/);
    assert.match(r.content[0].text, /AS Roma vs Ajax \| id EV1\n {2}3-way ML, regulation \(home = AS Roma, away = Ajax\): draftkings: home \+140 \/ draw \+250 \/ away \+200/);
    assert.match(r.content[0].text, /Total goals, regulation: draftkings 2\.5: over -120 \/ under -110/);
    assert.equal(r.structuredContent.matches[0].props, undefined, "the slate carries no prop rows");

    const team = await reg([{ data: [full(), event(threeWay({ fanduel: ["-150", "+280", "+400"] }), { eventID: "EV2", teams: { home: { teamID: "A", names: { long: "Bodø/Glimt" } }, away: { teamID: "B", names: { long: "Lyon" } } } })] }]).handlers["tkb_europa_matches"]!({ team: "bodo" } as never);
    assert.match(team.content[0].text, /2 matches returned, 1 matching "bodo"/);
    assert.doesNotMatch(team.content[0].text, /AS Roma/);
  });

  test("matches: a team filter that matches nothing says so and lists what did come back", async () => {
    const r = await reg([{ data: [full()] }]).handlers["tkb_europa_matches"]!({ team: "lyon" } as never);
    assert.match(r.content[0].text, /No match in this window involves "lyon"\. Matches SGO returned: AS Roma vs Ajax\./);
    assert.doesNotMatch(r.content[0].text, /Three different causes/, "a filter miss is not reported as an empty slate");
  });

  test("matches: default window is the next 8 days, and an empty slate names its three causes", async () => {
    const { handlers, calls } = reg([{ data: [] }]);
    const r = await handlers["tkb_europa_matches"]!({} as never);
    assert.equal(calls[0]!.startsAfter, "2026-12-09T20:00:00.000Z");
    assert.equal(calls[0]!.startsBefore, "2026-12-17T20:00:00.000Z");
    assert.match(r.content[0].text, /no matches in this window, match lines not posted yet.*or the current key not returning the league/);
    assert.match(r.content[0].text, /tkb_europa_check/);
    assert.equal(r.isError, undefined);
  });

  test("matches: another league's events are discarded and a capped fetch says TRUNCATED", async () => {
    const wrong = await reg([{ data: [full(), event([], { eventID: "X", leagueID: "EPL" })] }]).handlers["tkb_europa_matches"]!({} as never);
    assert.match(wrong.content[0].text, /1 matches returned.*1 events from another league were discarded/);
    const capped = reg([{ data: [full()], nextCursor: "abc" }]);
    const r = await capped.handlers["tkb_europa_matches"]!({ limit: "1" } as never);
    assert.equal(capped.calls.length, 1, "a string limit is honoured and the fetch stops at it");
    assert.equal(capped.calls[0]!.limit, 1);
    assert.match(r.content[0].text, /TRUNCATED at 1/);
  });

  test("matches: a started match is listed as WITHHELD, with no prices", async () => {
    const r = await reg([{ data: [event(threeWay({ draftkings: ["+136", "+245", "+195"] }), { status: { startsAt: KICKOFF, started: true, live: true, displayShort: "HT" } })] }]).handlers["tkb_europa_matches"]!({} as never);
    assert.match(r.content[0].text, /WITHHELD: The match has started \(HT\)/);
    assert.match(r.content[0].text, /0 with a publishable match line/);
    assert.doesNotMatch(r.content[0].text, /\+140/);
  });

  test("odds: one event by id, lines and props, everything else counted", async () => {
    const { handlers, calls } = reg([{ data: [full()] }]);
    const r = await handlers["tkb_europa_odds"]!({ eventID: "EV1" } as never);
    assert.deepEqual(calls[0], { leagueID: "UEFA_EUROPA_LEAGUE", eventIDs: "EV1", bookmakerID: DEFAULT_BOOK_ORDER.join(","), limit: 1 });
    const t = r.content[0].text as string;
    assert.match(t, /MATCH LINES\n3-way ML/);
    assert.match(t, /2-way ML, regulation \(draw handling NOT stated by SGO\): not on the event/);
    assert.match(t, /PLAYER PROPS: 3 priced rows on the event, 2 players\./);
    assert.match(t, /Paulo Dybala \(AS Roma\) \| Shots On Target \| draftkings 1\.5: over -130 \/ under -110/);
    assert.match(t, /Wout Weghorst \(Ajax\) \| Anytime Goalscorer \| draftkings: yes \+210 \[ONE-SIDED\]/);
    assert.match(t, /about 1 entity/);
    assert.equal(r.structuredContent.match.props.length, 3);
  });

  test("odds: include, player, market and a string maxRows all take effect", async () => {
    const lines = await reg([{ data: [full()] }]).handlers["tkb_europa_odds"]!({ eventID: "EV1", include: "lines" } as never);
    assert.doesNotMatch(lines.content[0].text, /PLAYER PROPS/);
    assert.match(lines.content[0].text, /NOT SHOWN: player market \(props not requested\) 5/);
    const onlyProps = await reg([{ data: [full()] }]).handlers["tkb_europa_odds"]!({ eventID: "EV1", include: "props" } as never);
    assert.doesNotMatch(onlyProps.content[0].text, /MATCH LINES/);
    const player = await reg([{ data: [full()] }]).handlers["tkb_europa_odds"]!({ eventID: "EV1", player: "dybala", market: "shots on" } as never);
    assert.match(player.content[0].text, /3 priced rows on the event, 1 after player "dybala" and market "shots on", 1 players/);
    assert.doesNotMatch(player.content[0].text, /Weghorst/);
    const clipped = await reg([{ data: [full()] }]).handlers["tkb_europa_odds"]!({ eventID: "EV1", maxRows: "1" } as never);
    assert.match(clipped.content[0].text, /ROWS CLIPPED: showing 1 of 3/);
    assert.equal(clipped.structuredContent.match.props.length, 1);
    const nobody = await reg([{ data: [full()] }]).handlers["tkb_europa_odds"]!({ eventID: "EV1", player: "nobody" } as never);
    assert.match(nobody.content[0].text, /No prop row matches that filter/);
  });

  test("odds: no props says whether players are attached", async () => {
    const none = await reg([{ data: [event(threeWay({ draftkings: ["+136", "+245", "+195"] }), { players: {} })] }]).handlers["tkb_europa_odds"]!({ eventID: "EV1" } as never);
    assert.match(none.content[0].text, /No players are attached to this match yet/);
    const attached = await reg([{ data: [event(threeWay({ draftkings: ["+136", "+245", "+195"] }))] }]).handlers["tkb_europa_odds"]!({ eventID: "EV1" } as never);
    assert.match(attached.content[0].text, /Players are attached but no prop has a complete price/);
  });

  test("odds: a missing id, another event's payload and another league are all refused by name", async () => {
    const missing = await reg([{ data: [] }]).handlers["tkb_europa_odds"]!({ eventID: "NOPE" } as never);
    assert.match(missing.content[0].text, /No Europa League event came back for id NOPE/);
    const other = await reg([{ data: [full()] }]).handlers["tkb_europa_odds"]!({ eventID: "DIFFERENT" } as never);
    assert.match(other.content[0].text, /No Europa League event came back for id DIFFERENT/, "an event with another id is never answered as the one asked for");
    const league = await reg([{ data: [event([], { leagueID: "UEFA_CHAMPIONS_LEAGUE" })] }]).handlers["tkb_europa_odds"]!({ eventID: "EV1" } as never);
    assert.ok(league.isError);
    assert.match(league.content[0].text, /is a UEFA_CHAMPIONS_LEAGUE event, not Europa League/);
    const started = await reg([{ data: [event(Object.values(full().odds!), { status: { startsAt: KICKOFF, live: true, displayShort: "2nd" } })] }]).handlers["tkb_europa_odds"]!({ eventID: "EV1" } as never);
    assert.match(started.content[0].text, /WITHHELD: The match has started \(2nd\)/);
    assert.doesNotMatch(started.content[0].text, /MATCH LINES/);
  });

  test("a provider failure is returned as an error, not thrown", async () => {
    const { server, handlers } = capture();
    registerEuropaTools(server, { getEvents: async () => { throw new Error("SGO 429"); } } as never, () => NOW);
    for (const [name, args] of [["tkb_europa_check", {}], ["tkb_europa_matches", {}], ["tkb_europa_odds", { eventID: "EV1" }]] as const) {
      const r = await handlers[name]!(args as never);
      assert.ok(r.isError, name);
      assert.match(r.content[0].text, /SGO 429/);
    }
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

  test("the tools are registered in src/index.ts with the SGO client", () => {
    const idx = read("src/index.ts");
    assert.match(idx, /import \{ registerEuropaTools \} from "\.\/europa\/tools\.js";/);
    assert.match(idx, /^\s*registerEuropaTools\(server, sgo\);$/m);
  });

  test("package.json and SERVER_VERSION agree", () => {
    const pkg = JSON.parse(read("package.json")).version as string;
    assert.equal(/const SERVER_VERSION = "([^"]+)";/.exec(read("src/index.ts"))?.[1], pkg);
  });

  test("Europa League is not a sport code, so no existing tool or run changes", () => {
    assert.deepEqual(Object.keys(SPORT_CONFIG).sort(), ["atp", "cbb", "cfb", "epl", "mlb", "nba", "nfl", "nhl", "ucl", "ufc", "wnba", "wta"]);
    assert.equal(Object.values(SPORT_CONFIG).some((c) => c.sgoLeagueID === EUROPA_LEAGUE_ID), false);
  });

  test("nothing outside src/europa imports it except src/index.ts", () => {
    const importers = walk("src").filter((f) => !f.startsWith(join("src", "europa")) && /from "[^"]*europa\//.test(read(f)));
    assert.deepEqual(importers, [join("src", "index.ts")]);
  });
});
