import type { SGOEvent, SGOOdd } from "../types.js";
import { DEFAULT_BOOKMAKERS } from "../constants.js";
import { parseOddID } from "../services/oddIdParser.js";
import { isBlockedBookmaker, roundToNearestTen, impliedProbability } from "../services/oddsPricing.js";
import { OU_PROP_MARKETS, YES_NO_MARKETS } from "../services/marketCatalog.js";

/**
 * UEFA EUROPA LEAGUE LINES AND PROPS FROM SPORTSGAMEODDS. ADDED v2.22.0. PURE.
 *
 * SELF-CONTAINED, same model as src/tennis/. Nothing outside src/europa/ imports this
 * folder except one register line in src/index.ts. Europa League is deliberately NOT a
 * row in SPORT_CONFIG, so no existing tool, enum or scheduled run changes. This file
 * only READS shared helpers (oddID parser, book block lists, house rounding, the
 * soccer market catalog that EPL and UCL already share).
 *
 * WHAT IS DOCUMENTED VERSUS MEASURED. The leagueID `UEFA_EUROPA_LEAGUE` (sportID
 * SOCCER) is from SGO's league list, read 2026-12-09. The soccer shapes used here are
 * the ones this connector already measured on EPL and UCL: match lines settle on the
 * `reg` period, player props on `game`, `points` is goals. Whether the ROOKIE key
 * returns this league was NOT known at build time: tkb_europa_check measures it.
 * Because the exact set of markets on a Europa League event had not been seen, this
 * parser CLASSIFIES WHAT THE EVENT CARRIES rather than asking for fixed oddIDs and
 * treating a miss as "not posted". Everything it does not show is counted with the
 * reason.
 *
 * LABELLING IS THE JOB. A price is published only when:
 *   - both team names are present on the event;
 *   - the match has not started (a started or finished match carries live or closed
 *     prices), unless the caller explicitly ignores status for a diagnostic count;
 *   - the oddID parses, and for moneyline, three-way and spread the oddID's entity
 *     and side AGREE (home with home, away with away, draw on the `all` entity).
 *     Sides are never assigned by array position;
 *   - EVERY side of the market comes from ONE named book. A home price from one book
 *     and a draw price from another are never combined into one market;
 *   - the book is a real sportsbook (not blocked) and in the allowed list, its entry is
 *     not flagged unavailable, and its price parses as American odds;
 *   - a total has the same number on over and under at that book; a spread has
 *     mirrored numbers (home -0.5, away +0.5);
 *   - the sides' implied probabilities sum to a sane overround (100% to 125%).
 * Anything else is WITHHELD or counted as dropped, with the reason. Never repaired.
 *
 * `bookOdds` and `fairOdds` are never read: they are a cross-book median and a model
 * output, not prices anyone can bet.
 */

export const EUROPA_LEAGUE_ID = "UEFA_EUROPA_LEAGUE";
export const MIN_OVERROUND = 1.0;
export const MAX_OVERROUND = 1.25;

/** Default books, in the connector's own order. First complete book is the primary. */
export const DEFAULT_BOOK_ORDER: string[] = DEFAULT_BOOKMAKERS.split(",").map((b) => b.trim()).filter(Boolean);

/**
 * The match-line oddIDs, used ONLY to keep a slate request small. SGO treats oddIDs as
 * an event filter too (measured v2.9.1), so a match carrying none of these does not
 * come back from a request that passes them. tools.ts says so in its output.
 */
export const MATCH_LINE_ODD_IDS: string[] = [
  "points-home-reg-ml3way-home",
  "points-away-reg-ml3way-away",
  "points-all-reg-ml3way-draw",
  "points-home-reg-ml-home",
  "points-away-reg-ml-away",
  "points-home-reg-sp-home",
  "points-away-reg-sp-away",
  "points-all-reg-ou-over",
  "points-all-reg-ou-under",
];

const fmt = (n: number) => (n > 0 ? `+${n}` : String(n));

/** American odds string to integer. null unless it is a real American price. */
export function parseAmerican(v: unknown): number | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const s = String(v).trim().replace(/^\+/, "");
  if (!/^-?\d+$/.test(s)) return null;
  const n = parseInt(s, 10);
  return Number.isFinite(n) && Math.abs(n) >= 100 ? n : null;
}

export interface Price {
  americanOdds: string;
  roundedOdds: string;
}

/** One book's complete version of one market. Every side is from this book. */
export interface BookSet {
  book: string;
  /** The total, the prop number, or the HOME side's spread. null for moneylines and yes/no. */
  line: string | null;
  sides: Record<string, Price>;
  /** null when the market is one-sided and no overround can be computed. */
  overroundPct: number | null;
  oneSided: boolean;
}

export interface Market {
  priced: boolean;
  /** books[0] is the primary: the first complete book in the default order. */
  books: BookSet[];
  withheld: string[];
}

interface Quote {
  odds: number;
  line: string | null;
}

type Counter = Record<string, number>;
const bump = (c: Counter, k: string, by = 1) => (c[k] = (c[k] ?? 0) + by);

/** One book's quote on one odd, or the reason there is none. */
function quoteFrom(odd: SGOOdd | undefined, book: string): Quote | string {
  if (!odd) return "side missing";
  const e = odd.byBookmaker?.[book];
  if (!e) return "side missing";
  if (e.available === false) return "flagged unavailable";
  const odds = parseAmerican(e.odds);
  if (odds === null) return "price is not American odds";
  const rawLine = e.spread ?? e.overUnder;
  const line = rawLine === undefined || rawLine === null || String(rawLine).trim() === "" ? null : String(rawLine).trim();
  return { odds, line };
}

export type LineRule = "none" | "same" | "mirror";

/**
 * Build one market from its side odds. PURE.
 * `sides` maps a side name to its odd. `lineRule`: "same" for totals and props (one
 * number on both sides), "mirror" for spreads (home -0.5, away +0.5), "none" for
 * moneylines and yes/no. `allowOneSided` lets a prop that only posts one side (anytime
 * goalscorer "yes") through, flagged, when no book has both sides.
 */
export function buildMarket(
  sides: Record<string, SGOOdd | undefined>,
  opts: { lineRule: LineRule; allowed: string[]; allowOneSided?: boolean; mirrorBase?: string }
): Market {
  const sideNames = Object.keys(sides);
  const books: BookSet[] = [];
  const oneSidedBooks: BookSet[] = [];
  const rejected: Counter = {};

  for (const book of opts.allowed) {
    if (isBlockedBookmaker(book)) {
      bump(rejected, "blocked book");
      continue;
    }
    const got: Record<string, Quote> = {};
    const miss: string[] = [];
    for (const s of sideNames) {
      const q = quoteFrom(sides[s], book);
      if (typeof q === "string") miss.push(q);
      else got[s] = q;
    }
    const have = Object.keys(got);
    if (!have.length) continue;

    const price = (q: Quote): Price => ({ americanOdds: fmt(q.odds), roundedOdds: roundToNearestTen(q.odds) });

    if (miss.length) {
      if (opts.allowOneSided && have.length === 1) {
        const only = got[have[0]!]!;
        if (opts.lineRule !== "none" && only.line === null) {
          bump(rejected, "price with no line");
          continue;
        }
        oneSidedBooks.push({ book, line: opts.lineRule === "none" ? null : only.line, sides: { [have[0]!]: price(only) }, overroundPct: null, oneSided: true });
      } else {
        bump(rejected, `incomplete at one book (${miss[0]})`);
      }
      continue;
    }

    let line: string | null = null;
    if (opts.lineRule === "same") {
      const ls = sideNames.map((s) => got[s]!.line);
      if (ls.some((l) => l === null)) {
        bump(rejected, "price with no line");
        continue;
      }
      if (new Set(ls.map((l) => parseFloat(l!))).size !== 1) {
        bump(rejected, "sides carry different numbers");
        continue;
      }
      line = ls[0]!;
    } else if (opts.lineRule === "mirror") {
      const base = opts.mirrorBase ?? sideNames[0]!;
      const other = sideNames.find((s) => s !== base)!;
      const a = got[base]!.line;
      const b = got[other]!.line;
      if (a === null || b === null) {
        bump(rejected, "price with no line");
        continue;
      }
      const fa = parseFloat(a);
      const fb = parseFloat(b);
      if (!Number.isFinite(fa) || !Number.isFinite(fb) || fa !== -fb) {
        bump(rejected, "spread numbers do not mirror");
        continue;
      }
      line = fa > 0 ? `+${fa}` : String(fa);
    }

    const over = sideNames.reduce((sum, s) => sum + impliedProbability(got[s]!.odds), 0);
    if (over < MIN_OVERROUND || over > MAX_OVERROUND) {
      bump(rejected, `overround ${(over * 100).toFixed(1)}% outside 100% to 125%`);
      continue;
    }
    const out: Record<string, Price> = {};
    for (const s of sideNames) out[s] = price(got[s]!);
    books.push({ book, line, sides: out, overroundPct: Math.round(over * 1000) / 10, oneSided: false });
  }

  if (books.length) return { priced: true, books, withheld: [] };
  if (oneSidedBooks.length) return { priced: true, books: oneSidedBooks, withheld: [] };
  const why = Object.entries(rejected).map(([k, v]) => `${k} x${v}`);
  return {
    priced: false,
    books: [],
    withheld: why.length ? why : ["no allowed sportsbook has posted this market"],
  };
}

export interface PropRow {
  player: string;
  playerID: string;
  team: string | null;
  market: string;
  statID: string;
  kind: "ou" | "yn";
  books: BookSet[];
}

export type MatchState = "PRE_MATCH" | "STARTED" | "FINAL" | "CANCELLED";

export interface EuropaMatch {
  eventID: string;
  startsAt: string | null;
  home: string | null;
  away: string | null;
  matchup: string;
  state: MatchState;
  statusLabel: string | null;
  /** Why nothing on this match is published. Empty when lines can be read. */
  withheld: string[];
  threeWay: Market | null;
  twoWay: Market | null;
  spread: Market | null;
  total: Market | null;
  teamTotals: { home: Market | null; away: Market | null };
  bothTeamsToScore: Market | null;
  props: PropRow[];
  /** Counts of what was on the event and not shown, by reason. */
  dropped: Counter;
  statIDsNotInCatalog: Counter;
  oddsOnEvent: number;
  playersOnEvent: number;
}

export function matchState(event: SGOEvent, now: number): { state: MatchState; label: string | null } {
  const s = (event.status ?? {}) as SGOEvent["status"] & { ended?: boolean; cancelled?: boolean };
  const label = s.displayShort ?? null;
  if (s.cancelled === true || /^canc/i.test(label ?? "")) return { state: "CANCELLED", label };
  if (s.completed === true || s.ended === true) return { state: "FINAL", label };
  if (s.live === true || s.started === true) return { state: "STARTED", label };
  const t = s.startsAt ? Date.parse(s.startsAt) : NaN;
  if (!Number.isNaN(t) && t <= now) return { state: "STARTED", label };
  return { state: "PRE_MATCH", label };
}

const cleanTeam = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/**
 * Parse one Europa League event. PURE.
 * `ignoreStatus` is for tkb_europa_check only: it counts what a started or finished
 * event carries without those prices ever being presented as publishable.
 */
export function parseEuropaMatch(
  event: SGOEvent,
  opts: { now?: number; allowed?: string[]; ignoreStatus?: boolean; wantProps?: boolean } = {}
): EuropaMatch {
  const now = opts.now ?? Date.now();
  const allowed = opts.allowed ?? DEFAULT_BOOK_ORDER;
  const home = cleanTeam(event.teams?.home?.names?.long);
  const away = cleanTeam(event.teams?.away?.names?.long);
  const { state, label } = matchState(event, now);
  const odds = event.odds ?? {};
  const players = event.players ?? {};

  const out: EuropaMatch = {
    eventID: event.eventID,
    startsAt: event.status?.startsAt ?? null,
    home,
    away,
    matchup: `${home ?? "home team ?"} vs ${away ?? "away team ?"}`,
    state,
    statusLabel: label,
    withheld: [],
    threeWay: null,
    twoWay: null,
    spread: null,
    total: null,
    teamTotals: { home: null, away: null },
    bothTeamsToScore: null,
    props: [],
    dropped: {},
    statIDsNotInCatalog: {},
    oddsOnEvent: Object.keys(odds).length,
    playersOnEvent: Object.keys(players).length,
  };

  if (!home || !away) out.withheld.push("A team name is missing on the event, so no price can be labelled.");
  if (state !== "PRE_MATCH" && !opts.ignoreStatus) {
    out.withheld.push(
      state === "CANCELLED"
        ? "The match is cancelled."
        : `The match has ${state === "FINAL" ? "finished" : "started"}${label ? ` (${label})` : ""}: prices on it are live or closed, not pre-match.`
    );
  }
  if (out.withheld.length) return out;

  // ---- Classify every odd the event carries. Nothing is looked up by a fixed string. ----
  const core: Record<string, Record<string, SGOOdd>> = { ml3way: {}, ml: {}, sp: {}, total: {}, ttHome: {}, ttAway: {}, btts: {} };
  const propGroups = new Map<string, { playerID: string; statID: string; kind: "ou" | "yn"; sides: Record<string, SGOOdd> }>();

  for (const [key, odd] of Object.entries(odds)) {
    const p = parseOddID(odd?.oddID ?? key);
    if (!p) {
      bump(out.dropped, "oddID did not parse");
      continue;
    }
    if (odd.cancelled) {
      bump(out.dropped, "market cancelled");
      continue;
    }
    const teamEntity = p.entity === "home" || p.entity === "away" || p.entity === "all";

    if (teamEntity) {
      if (p.statID === "points" && p.period === "reg") {
        if (p.betType === "ml3way") {
          if (p.side === "draw" && p.entity === "all") core.ml3way!.draw = odd;
          else if ((p.side === "home" || p.side === "away") && p.entity === p.side) core.ml3way![p.side] = odd;
          else if (p.side === "home" || p.side === "away" || p.side === "draw") bump(out.dropped, "entity and side disagree");
          else bump(out.dropped, "three-way combination side (double chance), not shown");
          continue;
        }
        if (p.betType === "ml" || p.betType === "sp") {
          if ((p.side === "home" || p.side === "away") && p.entity === p.side) core[p.betType]![p.side] = odd;
          else bump(out.dropped, "entity and side disagree");
          continue;
        }
        if (p.betType === "ou" && (p.side === "over" || p.side === "under")) {
          const bucket = p.entity === "all" ? core.total! : p.entity === "home" ? core.ttHome! : core.ttAway!;
          bucket[p.side] = odd;
          continue;
        }
      }
      if (p.statID === "bothTeamsScored" && p.entity === "all" && p.betType === "yn" && (p.period === "reg" || p.period === "game") && (p.side === "yes" || p.side === "no")) {
        // Prefer the regulation market when an event carries both periods.
        if (p.period === "reg" || !core.btts![p.side]) core.btts![p.side] = odd;
        continue;
      }
      bump(out.dropped, `other team market (${p.statID}, ${p.period}, ${p.betType})`);
      continue;
    }

    // ---- Player markets ----
    if (!opts.wantProps) {
      bump(out.dropped, "player market (props not requested)");
      continue;
    }
    if (p.betType !== "ou" && p.betType !== "yn") {
      bump(out.dropped, `player market of type ${p.betType}`);
      continue;
    }
    if (p.period !== "game") {
      bump(out.dropped, `player market on period ${p.period}`);
      continue;
    }
    const sideOk = p.betType === "ou" ? p.side === "over" || p.side === "under" : p.side === "yes" || p.side === "no";
    if (!sideOk) {
      bump(out.dropped, "player market side not recognised");
      continue;
    }
    const gk = `${p.entity}|${p.statID}|${p.betType}`;
    let g = propGroups.get(gk);
    if (!g) propGroups.set(gk, (g = { playerID: p.entity, statID: p.statID, kind: p.betType, sides: {} }));
    g.sides[p.side] = odd;
  }

  const has = (o: Record<string, SGOOdd>) => Object.keys(o).length > 0;
  if (has(core.ml3way!)) out.threeWay = buildMarket({ home: core.ml3way!.home, draw: core.ml3way!.draw, away: core.ml3way!.away }, { lineRule: "none", allowed });
  if (has(core.ml!)) out.twoWay = buildMarket({ home: core.ml!.home, away: core.ml!.away }, { lineRule: "none", allowed });
  if (has(core.sp!)) out.spread = buildMarket({ home: core.sp!.home, away: core.sp!.away }, { lineRule: "mirror", mirrorBase: "home", allowed });
  if (has(core.total!)) out.total = buildMarket({ over: core.total!.over, under: core.total!.under }, { lineRule: "same", allowed });
  if (has(core.ttHome!)) out.teamTotals.home = buildMarket({ over: core.ttHome!.over, under: core.ttHome!.under }, { lineRule: "same", allowed });
  if (has(core.ttAway!)) out.teamTotals.away = buildMarket({ over: core.ttAway!.over, under: core.ttAway!.under }, { lineRule: "same", allowed });
  if (has(core.btts!)) out.bothTeamsToScore = buildMarket({ yes: core.btts!.yes, no: core.btts!.no }, { lineRule: "none", allowed, allowOneSided: true });

  // ---- Player props: name from the event's own players map, label from the soccer catalog. ----
  const ouCatalog = OU_PROP_MARKETS.ucl;
  const ynCatalog = YES_NO_MARKETS.ucl;
  for (const g of propGroups.values()) {
    const n = Object.keys(g.sides).length;
    const label = (g.kind === "ou" ? ouCatalog : ynCatalog).find((m) => m.statID === g.statID)?.label;
    if (!label) {
      bump(out.statIDsNotInCatalog, `${g.statID} (${g.kind})`, n);
      continue;
    }
    const pl = players[g.playerID];
    const name = cleanTeam(pl?.name);
    if (!name) {
      bump(out.dropped, "player market with no player name on the event", n);
      continue;
    }
    const m =
      g.kind === "ou"
        ? buildMarket({ over: g.sides.over, under: g.sides.under }, { lineRule: "same", allowed, allowOneSided: true })
        : buildMarket({ yes: g.sides.yes, no: g.sides.no }, { lineRule: "none", allowed, allowOneSided: true });
    if (!m.priced) {
      bump(out.dropped, "player market with no complete price at an allowed book", n);
      continue;
    }
    const team = pl?.teamID === event.teams.home.teamID ? home : pl?.teamID === event.teams.away.teamID ? away : null;
    out.props.push({ player: name, playerID: g.playerID, team, market: label, statID: g.statID, kind: g.kind, books: m.books });
  }
  out.props.sort((a, b) => a.player.localeCompare(b.player) || a.market.localeCompare(b.market));
  return out;
}

/** Odds per bookmaker key on one event, for the access check. PURE. */
export function booksSeen(event: SGOEvent): { book: string; odds: number; blocked: boolean; inDefault: boolean }[] {
  const c: Counter = {};
  for (const odd of Object.values(event.odds ?? {})) for (const b of Object.keys(odd?.byBookmaker ?? {})) bump(c, b);
  return Object.entries(c)
    .map(([book, n]) => ({ book, odds: n, blocked: isBlockedBookmaker(book), inDefault: DEFAULT_BOOK_ORDER.includes(book) }))
    .sort((a, b) => b.odds - a.odds);
}

/** Letters NFD does not decompose, common in European club and player names. */
const FOLD: Record<string, string> = { "ø": "o", "æ": "ae", "å": "a", "ß": "ss", "đ": "d", "ł": "l", "ı": "i", "œ": "oe", "þ": "th", "ð": "d" };
const norm = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[øæßđłıœþð]/g, (c) => FOLD[c] ?? c)
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** Accent and case insensitive containment, for the player and team filters. */
export function nameContains(haystack: string | null, needle: string): boolean {
  const n = norm(needle);
  return !!haystack && n.length > 0 && norm(haystack).includes(n);
}

// ---- Text rendering, kept here so tools.ts stays thin and this stays testable. ----

const bookText = (b: BookSet, order: string[]) => order.filter((s) => b.sides[s]).map((s) => `${s} ${b.sides[s]!.roundedOdds}`).join(" / ");

export function marketText(name: string, m: Market | null, order: string[], maxBooks = 3): string {
  if (!m) return `${name}: not on the event`;
  if (!m.priced) return `${name}: WITHHELD (${m.withheld.join("; ")})`;
  return (
    `${name}: ` +
    m.books
      .slice(0, maxBooks)
      .map((b) => `${b.book}${b.line !== null ? ` ${b.line}` : ""}: ${bookText(b, order)}${b.oneSided ? " [ONE-SIDED]" : ""}`)
      .join(" | ") +
    (m.books.length > maxBooks ? ` | +${m.books.length - maxBooks} more books` : "")
  );
}

/**
 * The match-line rows for one match. `compact` (slate view) keeps the 3-way row even
 * when absent, so a missing moneyline is visible, and omits other absent markets.
 */
export function matchLinesText(m: EuropaMatch, compact = false, maxBooks = 3): string[] {
  const h = m.home ?? "home";
  const a = m.away ?? "away";
  const rows: [string, Market | null, string[], boolean][] = [
    [`3-way ML, regulation (home = ${h}, away = ${a})`, m.threeWay, ["home", "draw", "away"], true],
    ["2-way ML, regulation (draw handling NOT stated by SGO)", m.twoWay, ["home", "away"], false],
    [`Spread, regulation (number is ${h}'s)`, m.spread, ["home", "away"], false],
    ["Total goals, regulation", m.total, ["over", "under"], false],
    [`${h} team total`, m.teamTotals.home, ["over", "under"], false],
    [`${a} team total`, m.teamTotals.away, ["over", "under"], false],
    ["Both teams to score", m.bothTeamsToScore, ["yes", "no"], false],
  ];
  return rows.filter(([, mk, , always]) => !compact || always || mk !== null).map(([n, mk, o]) => marketText(n, mk, o, maxBooks));
}

export function propText(r: PropRow, maxBooks = 2): string {
  const order = r.kind === "ou" ? ["over", "under"] : ["yes", "no"];
  return (
    `${r.player} (${r.team ?? "team ?"}) | ${r.market} | ` +
    r.books
      .slice(0, maxBooks)
      .map((b) => `${b.book}${b.line !== null ? ` ${b.line}` : ""}: ${bookText(b, order)}${b.oneSided ? " [ONE-SIDED]" : ""}`)
      .join(" | ") +
    (r.books.length > maxBooks ? ` | +${r.books.length - maxBooks} more` : "")
  );
}

export function droppedText(m: EuropaMatch): string {
  const d = Object.entries(m.dropped).sort((x, y) => y[1] - x[1]);
  const c = Object.entries(m.statIDsNotInCatalog).sort((x, y) => y[1] - x[1]);
  const parts: string[] = [];
  const cap = (rows: [string, number][]) =>
    rows.slice(0, 12).map(([k, v]) => `${k} ${v}`).join("; ") + (rows.length > 12 ? `; +${rows.length - 12} more reasons` : "");
  if (d.length) parts.push(`NOT SHOWN: ${cap(d)}.`);
  if (c.length) parts.push(`STATIDS NOT IN THE SOCCER CATALOG: ${cap(c)}.`);
  return parts.join(" ");
}
