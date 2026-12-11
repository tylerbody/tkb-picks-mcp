import { roundToNearestTen, impliedProbability, isBlockedBookmaker } from "../services/oddsPricing.js";

/**
 * EUROLEAGUE BASKETBALL GAME LINES FROM THE ODDS API. ADDED v2.25.0. PURE.
 *
 * SELF-CONTAINED: nothing outside src/euroleague/ imports this folder except one
 * register line in src/index.ts. EuroLeague is not a sport code and is not in
 * SPORT_CONFIG. It touches no SportsGameOdds, ESPN or MoviOdds code, and costs zero
 * SGO entities. Removing the folder and that line removes the feature.
 *
 * WHY THIS PROVIDER. SportsGameOdds' league list has no EuroLeague basketball
 * (read 2026-12-10). The Odds API carries it as sport key `basketball_euroleague` with
 * h2h, spreads and totals on every plan including the free one.
 *
 * THE SHAPE, from the provider's v4 docs and its EuroLeague page, read 2026-12-10:
 *   GET /v4/sports/basketball_euroleague/odds -> [ {
 *     id, sport_key, commence_time, home_team, away_team,
 *     bookmakers: [ { key, title, last_update, markets: [ {
 *       key: "h2h" | "spreads" | "totals", last_update,
 *       outcomes: [ { name, price, point? } ] } ] } ] } ]
 * h2h and spreads outcomes are named with the TEAM NAME; totals with "Over"/"Under".
 * NOT YET MEASURED on a live response when this was written: which bookmakers return
 * for this league in the `us` region. The parser therefore reports every book it sees
 * and says which are house books.
 *
 * LABELLING IS THE JOB. A market is published for a book only when:
 *   - the game has not tipped (commence_time in the future);
 *   - the outcome names match the event's own home_team and away_team exactly. Sides
 *     are assigned by NAME, never by position in the outcomes array;
 *   - there are exactly two outcomes (no draw in basketball; a third outcome is
 *     refused, not ignored);
 *   - prices are American integers (the request asks for oddsFormat=american);
 *   - spread points mirror, total points match;
 *   - the two prices form a sane overround (100% to 120%);
 *   - the side laying points is not that book's moneyline underdog;
 *   - the market's last_update is not older than 12 hours.
 * Anything else is dropped for that book and counted with the reason. Never repaired.
 *
 * BOOKS. House books (the connector's default list) are publishable. Offshore books,
 * pick'em and DFS apps, exchanges and prediction markets are blocked and counted. Any
 * other real sportsbook (Pinnacle, bet365 and similar) is shown under OTHER BOOKS as a
 * reference price, clearly marked as not a house book.
 */

export const EUROLEAGUE_SPORT_KEY = "basketball_euroleague";
export const MIN_OVERROUND = 1.0;
export const MAX_OVERROUND = 1.2;
export const STALE_AFTER_MS = 12 * 60 * 60 * 1000;

/** The Odds API key for each house book, in the connector's default order. */
export const HOUSE_BOOKS: { key: string; name: string }[] = [
  { key: "draftkings", name: "draftkings" },
  { key: "fanduel", name: "fanduel" },
  { key: "betmgm", name: "betmgm" },
  { key: "williamhill_us", name: "caesars" },
  { key: "hardrockbet", name: "hardrockbet" },
  { key: "betrivers", name: "betrivers" },
  { key: "espnbet", name: "espnbet" },
  { key: "ballybet", name: "ballybet" },
];

/**
 * The Odds API spells some keys differently from SportsGameOdds ("betonlineag",
 * "mybookieag"), so the shared block list alone would let them through.
 */
const BLOCKED_ODDS_API_KEYS = new Set([
  // offshore and unregulated
  "bovada", "betonlineag", "mybookieag", "betus", "lowvig", "betanysports", "everygame", "gtbets", "onexbet",
  // pick'em and DFS
  "prizepicks", "underdog", "pick6", "betr_us_dfs", "sleeper", "dabble_au", "parlayplay",
  // exchanges and prediction markets (contract prices, lay prices)
  "betfair_ex_uk", "betfair_ex_eu", "betfair_ex_au", "matchbook", "smarkets", "novig", "prophetx", "kalshi", "polymarket", "betopenly",
  // not publishable
  "fliff", "rebet",
]);

export function bookStatus(key: string): { status: "house" | "other" | "blocked"; name: string } {
  const house = HOUSE_BOOKS.find((b) => b.key === key);
  if (house) return { status: "house", name: house.name };
  if (BLOCKED_ODDS_API_KEYS.has(key) || isBlockedBookmaker(key)) return { status: "blocked", name: key };
  return { status: "other", name: key };
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const fmt = (n: number) => (n > 0 ? `+${n}` : String(n));
const fmtLine = (n: number) => (n > 0 ? `+${n}` : n === 0 ? "PK" : String(n));

/** American price as The Odds API sends it with oddsFormat=american: an integer, |p| >= 100. */
export function americanPrice(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && Math.abs(v) >= 100 ? v : null;
}

export interface Px {
  americanOdds: string;
  roundedOdds: string;
}
export interface BookLines {
  book: string;
  house: boolean;
  moneyline: { home: Px; away: Px } | null;
  /** `line` is the HOME team's number. */
  spread: { line: string; home: Px; away: Px } | null;
  total: { line: string; over: Px; under: Px } | null;
  /** Minutes since the newest market update at this book, or null when unknown. */
  ageMinutes: number | null;
}
export interface EuroleagueGame {
  eventId: string;
  startsAt: string | null;
  home: string;
  away: string;
  matchup: string;
  state: "PRE_GAME" | "STARTED";
  withheld: string[];
  /** House books first, in the default order, then other books. */
  books: BookLines[];
  priced: boolean;
  dropped: Record<string, number>;
}

const px = (n: number): Px => ({ americanOdds: fmt(n), roundedOdds: roundToNearestTen(n) });
const sane = (a: number, b: number) => {
  const s = impliedProbability(a) + impliedProbability(b);
  return s >= MIN_OVERROUND && s <= MAX_OVERROUND;
};

/** PURE. One Odds API event to labelled lines per book. null when it has no usable teams. */
export function parseEuroleagueEvent(event: unknown, now: number): EuroleagueGame | null {
  const ev = obj(event);
  const home = str(ev?.home_team);
  const away = str(ev?.away_team);
  const id = str(ev?.id);
  if (!ev || !home || !away || !id || home === away) return null;
  const startsAt = str(ev.commence_time);
  const t = startsAt ? Date.parse(startsAt) : NaN;
  const out: EuroleagueGame = {
    eventId: id,
    startsAt,
    home,
    away,
    matchup: `${away} at ${home}`,
    state: !Number.isNaN(t) && t <= now ? "STARTED" : "PRE_GAME",
    withheld: [],
    books: [],
    priced: false,
    dropped: {},
  };
  const drop = (why: string) => (out.dropped[why] = (out.dropped[why] ?? 0) + 1);
  if (Number.isNaN(t)) out.withheld.push("No start time on the event, so pre-game cannot be confirmed.");
  else if (out.state === "STARTED") out.withheld.push("The game has tipped off: prices are live, not pre-game.");
  if (out.withheld.length) return out;

  for (const b of arr(ev.bookmakers)) {
    const bo = obj(b);
    const key = str(bo?.key);
    if (!bo || !key) {
      drop("bookmaker entry with no key");
      continue;
    }
    const st = bookStatus(key);
    if (st.status === "blocked") {
      drop(`blocked book (${key})`);
      continue;
    }
    const lines: BookLines = { book: st.name, house: st.status === "house", moneyline: null, spread: null, total: null, ageMinutes: null };
    let newest = NaN;
    // Two outcomes by NAME. Returns null with a counted reason otherwise.
    const pair = (m: Obj, a: string, bName: string, label: string): [Obj, Obj] | null => {
      const outs = arr(m.outcomes).map(obj).filter((o): o is Obj => !!o);
      if (outs.length !== 2) {
        drop(`${label}: ${outs.length} outcomes, expected 2`);
        return null;
      }
      const x = outs.find((o) => str(o.name) === a);
      const y = outs.find((o) => str(o.name) === bName);
      if (!x || !y) {
        drop(`${label}: outcome names do not match the event`);
        return null;
      }
      return [x, y];
    };
    for (const m of arr(bo.markets)) {
      const mo = obj(m);
      const mk = str(mo?.key);
      if (!mo || !mk) continue;
      const upd = Date.parse(str(mo.last_update) ?? str(bo.last_update) ?? "");
      if (!Number.isNaN(upd) && now - upd > STALE_AFTER_MS) {
        drop(`${mk}: stale, last updated over 12 hours ago`);
        continue;
      }
      if (mk === "h2h") {
        const p = pair(mo, home, away, "moneyline");
        if (!p) continue;
        const h = americanPrice(p[0].price), a = americanPrice(p[1].price);
        if (h === null || a === null) drop("moneyline: price is not American odds");
        else if (!sane(h, a)) drop("moneyline: overround outside 100% to 120%");
        else lines.moneyline = { home: px(h), away: px(a) };
      } else if (mk === "spreads") {
        const p = pair(mo, home, away, "spread");
        if (!p) continue;
        const h = americanPrice(p[0].price), a = americanPrice(p[1].price);
        const hl = typeof p[0].point === "number" ? p[0].point : NaN, al = typeof p[1].point === "number" ? p[1].point : NaN;
        if (h === null || a === null) drop("spread: price is not American odds");
        else if (Number.isNaN(hl) || Number.isNaN(al)) drop("spread: missing point");
        else if (Math.abs(hl + al) > 1e-9) drop("spread: points do not mirror");
        else if (!sane(h, a)) drop("spread: overround outside 100% to 120%");
        else lines.spread = { line: fmtLine(hl), home: px(h), away: px(a) };
      } else if (mk === "totals") {
        const p = pair(mo, "Over", "Under", "total");
        if (!p) continue;
        const o = americanPrice(p[0].price), u = americanPrice(p[1].price);
        const ol = typeof p[0].point === "number" ? p[0].point : NaN, ul = typeof p[1].point === "number" ? p[1].point : NaN;
        if (o === null || u === null) drop("total: price is not American odds");
        else if (Number.isNaN(ol) || Number.isNaN(ul)) drop("total: missing point");
        else if (ol !== ul) drop("total: over and under points differ");
        else if (!sane(o, u)) drop("total: overround outside 100% to 120%");
        else lines.total = { line: String(ol), over: px(o), under: px(u) };
      } else {
        drop(`market ${mk} not read`);
        continue;
      }
      if (!Number.isNaN(upd) && (Number.isNaN(newest) || upd > newest)) newest = upd;
    }
    // The side laying points must not be this book's moneyline underdog.
    if (lines.moneyline && lines.spread && lines.spread.line !== "PK") {
      const h = parseInt(lines.moneyline.home.americanOdds, 10), a = parseInt(lines.moneyline.away.americanOdds, 10);
      const mlFav = h < a ? "home" : a < h ? "away" : null;
      const spFav = lines.spread.line.startsWith("-") ? "home" : "away";
      if (mlFav && mlFav !== spFav) {
        drop("spread: the moneyline underdog is laying points");
        lines.spread = null;
      }
    }
    if (!Number.isNaN(newest)) lines.ageMinutes = Math.max(0, Math.round((now - newest) / 60000));
    if (lines.moneyline || lines.spread || lines.total) out.books.push(lines);
  }

  const order = (b: BookLines) => {
    const i = HOUSE_BOOKS.findIndex((h) => h.name === b.book);
    return b.house && i >= 0 ? i : 100;
  };
  out.books.sort((a, b) => order(a) - order(b) || a.book.localeCompare(b.book));
  out.priced = out.books.some((b) => b.house);
  return out;
}

/** PURE. The /odds payload (an array of events) to parsed games. */
export function parseEuroleagueOdds(payload: unknown, now: number): { games: EuroleagueGame[]; unparsed: number } {
  const games: EuroleagueGame[] = [];
  let unparsed = 0;
  for (const e of arr(payload)) {
    if (str(obj(e)?.sport_key) && str(obj(e)?.sport_key) !== EUROLEAGUE_SPORT_KEY) {
      unparsed++;
      continue;
    }
    const g = parseEuroleagueEvent(e, now);
    if (g) games.push(g);
    else unparsed++;
  }
  games.sort((a, b) => (a.startsAt ?? "9").localeCompare(b.startsAt ?? "9"));
  return { games, unparsed };
}

const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
export function teamMatches(game: EuroleagueGame, needle: string): boolean {
  const n = norm(needle);
  return n.length > 0 && (norm(game.home).includes(n) || norm(game.away).includes(n));
}

function bookRow(g: EuroleagueGame, b: BookLines): string {
  const parts: string[] = [];
  if (b.moneyline) parts.push(`ML ${g.home} ${b.moneyline.home.roundedOdds} / ${g.away} ${b.moneyline.away.roundedOdds}`);
  if (b.spread) {
    const awayLine = b.spread.line === "PK" ? "PK" : b.spread.line.startsWith("-") ? `+${b.spread.line.slice(1)}` : `-${b.spread.line.slice(1)}`;
    parts.push(`Spread ${g.home} ${b.spread.line} (${b.spread.home.roundedOdds}) / ${g.away} ${awayLine} (${b.spread.away.roundedOdds})`);
  }
  if (b.total) parts.push(`Total ${b.total.line}: over ${b.total.over.roundedOdds} / under ${b.total.under.roundedOdds}`);
  return `${b.book}${b.ageMinutes !== null ? ` (updated ${b.ageMinutes} min ago)` : ""}: ${parts.join(" | ")}`;
}

export function euroleagueText(g: EuroleagueGame, maxOther = 3): string {
  const rows: string[] = [`${g.startsAt ?? "start ?"} | ${g.matchup} | id ${g.eventId}`];
  for (const w of g.withheld) rows.push(`  WITHHELD: ${w}`);
  if (!g.withheld.length) {
    const house = g.books.filter((b) => b.house);
    const other = g.books.filter((b) => !b.house);
    if (!house.length) rows.push("  NO HOUSE BOOK has a publishable line on this game.");
    for (const b of house) rows.push(`  ${bookRow(g, b)}`);
    if (other.length) {
      rows.push("  OTHER BOOKS (not house books, reference only):");
      for (const b of other.slice(0, maxOther)) rows.push(`    ${bookRow(g, b)}`);
      if (other.length > maxOther) rows.push(`    +${other.length - maxOther} more`);
    }
  }
  const d = Object.entries(g.dropped).sort((x, y) => y[1] - x[1]);
  if (d.length) rows.push(`  NOT SHOWN: ${d.slice(0, 8).map(([k, v]) => `${k} x${v}`).join("; ")}${d.length > 8 ? `; +${d.length - 8} more reasons` : ""}.`);
  return rows.join("\n");
}
