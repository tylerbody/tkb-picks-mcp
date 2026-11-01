import type { EspnClient } from "./espnClient.js";
import { roundToNearestTen, impliedProbability } from "./oddsPricing.js";
import { slateDayBounds } from "./slateDay.js";

/**
 * DRAFTKINGS GAME LINES VIA ESPN. ADDED v2.20.4.
 *
 * WHY. SportsGameOdds' NCAAB feed is missing most real D1 games. Measured 2026-10-30
 * and again 2026-11-01: SGO listed 44 CBB games for Nov 2, 43 of them D1 vs D2/D3/NAIA
 * exhibitions no book prices, and did NOT list Gonzaga vs Purdue, Arizona vs UCLA or
 * Army at Duke; Duke had zero SGO events Nov 1 to 12. ESPN's scoreboard lists those
 * games and carries DraftKings ML, spread and total on many of them (Gonzaga vs Purdue
 * GONZ -5.5, total 155.5, Gonzaga -245, Purdue +200, read 2026-11-01).
 *
 * THE SHAPE, verbatim from the live payload (Grambling at Northern Illinois, 401920912):
 *   competitions[0].odds[0] = {
 *     provider: { id: "100", name: "DraftKings" },
 *     details: "NIU -5.5", overUnder: 147.5, spread: -5.5,
 *     homeTeamOdds: { favorite: true,  underdog: false, team: { abbreviation: "NIU" } },
 *     awayTeamOdds: { favorite: false, underdog: true,  team: { abbreviation: "GRAM" } },
 *     moneyline:   { home: { close: { odds: "-238" }, open: { odds: "-238" } },
 *                    away: { close: { odds: "+195" }, open: { odds: "+195" } } },
 *     pointSpread: { home: { close: { line: "-5.5", odds: "-110" }, open: {...} },
 *                    away: { close: { line: "+5.5", odds: "-110" }, open: {...} } },
 *     total:       { over:  { close: { line: "o147.5", odds: "-110" }, open: {...} },
 *                    under: { close: { line: "u147.5", odds: "-110" }, open: {...} } } }
 * The ML values live under `moneyline`, NOT under homeTeamOdds/awayTeamOdds. "close" is
 * the latest number ESPN has; "open" is the opener. A blocked market reads "OFF"
 * (measured: Eastern Illinois at Indiana, both MLs "OFF" while the spread was -34.5).
 *
 * LABELLING IS THE WHOLE JOB. Every side is tied to a team by the competitor's own
 * `homeAway` field and the team id that ESPN repeats inside the odds object, never by
 * array position. A market is published only when it is internally consistent:
 *   - ML: both prices parse, the favourite flag agrees with which price is shorter, and
 *     the two implied probabilities sum to a sane overround (1.00 to 1.25).
 *   - Spread: home line is exactly minus the away line, the negative side is the side
 *     ESPN flags as favourite, and the `details` abbreviation names that same team.
 *   - Total: the over and under carry the same number, which also equals overUnder.
 *   - ML and spread must agree on who is favoured when both exist.
 * A market that fails any check is WITHHELD with the reason. It is never repaired or
 * guessed, because a mislabelled side published is worse than a missing one.
 *
 * WHAT IT IS NOT. One book (DraftKings), no timestamp in the payload, so freshness cannot
 * be proven: re-pull right before publishing. No player props, no period markets.
 */

export const ESPN_LINES_PATHS = {
  cbb: { sport: "basketball", league: "mens-college-basketball", groups: "50" },
  nba: { sport: "basketball", league: "nba", groups: null },
} as const;
export type EspnLinesSport = keyof typeof ESPN_LINES_PATHS;

const HOST = "https://site.web.api.espn.com";

export function espnScoreboardUrl(sport: EspnLinesSport, yyyymmdd: string): string {
  const p = ESPN_LINES_PATHS[sport];
  const groups = p.groups ? `&groups=${p.groups}` : "";
  return `${HOST}/apis/site/v2/sports/${p.sport}/${p.league}/scoreboard?dates=${yyyymmdd}${groups}&limit=500`;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** "-238" -> -238, "+195" -> 195, "EVEN"/"EV" -> 100. Anything else (OFF, "", null) -> null. */
export function parseAmerican(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && Math.abs(v) >= 100) return Math.trunc(v);
  const s = str(v);
  if (!s) return null;
  if (/^(even|ev)$/i.test(s)) return 100;
  const m = /^([+-]?)(\d{3,6})$/.exec(s);
  if (!m) return null;
  const n = Number(m[2]);
  return m[1] === "-" ? -n : n;
}

/** "-5.5" -> -5.5, "+5.5" -> 5.5, "o147.5" / "u147.5" -> 147.5, "PK"/"pk" -> 0. */
export function parseLine(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const s = str(v);
  if (!s) return null;
  if (/^pk$/i.test(s)) return 0;
  const m = /^[ou]?([+-]?\d+(?:\.\d+)?)$/i.exec(s);
  return m ? Number(m[1]) : null;
}

const fmtPrice = (n: number) => (n > 0 ? `+${n}` : String(n));
const fmtLine = (n: number) => (n > 0 ? `+${n}` : n === 0 ? "PK" : String(n));

export interface EspnTeam {
  espnId: string | null;
  /** The name every label uses. CBB: the school (team.location, "Purdue", "Miami (OH)").
   *  NBA: the nickname (team.name, "Lakers"), because the city is ambiguous: measured
   *  2026-11-01, location "Los Angeles" produced "Los Angeles ML", which could be the
   *  Lakers or the Clippers. */
  school: string;
  nickname: string | null; // team.name
  fullName: string; // team.displayName
  abbreviation: string | null;
}

export interface PricedSide {
  team?: string;
  line?: string;
  americanOdds: string;
  roundedOdds: string;
  open?: { line?: string; americanOdds: string } | null;
  pickLabel: string;
}

export interface EspnGameLines {
  espnEventId: string;
  startTimeISO: string | null;
  status: string; // pre | in | post | unknown
  matchup: string; // "Away @ Home" by school
  neutralSite: boolean;
  home: EspnTeam;
  away: EspnTeam;
  provider: string | null;
  priced: boolean;
  moneyline: { home: PricedSide; away: PricedSide; favorite: string } | null;
  spread: { home: PricedSide; away: PricedSide; favorite: string | null } | null;
  total: { over: PricedSide; under: PricedSide } | null;
  /** Markets present in the payload but not publishable, with the reason. */
  withheld: string[];
  notes: string[];
}

function team(c: Obj | null, labelBy: "school" | "nickname"): EspnTeam | null {
  const t = obj(c?.team);
  const nickname = str(t?.name);
  const location = str(t?.location) ?? str(t?.shortDisplayName) ?? str(t?.displayName);
  const school = labelBy === "nickname" ? nickname ?? str(t?.displayName) : location;
  if (!t || !school) return null;
  return {
    espnId: str(t.id),
    school,
    nickname,
    fullName: str(t.displayName) ?? school,
    abbreviation: str(t.abbreviation),
  };
}

function pickDraftKings(odds: unknown[]): { item: Obj | null; providers: string[] } {
  const items = odds.map(obj).filter((o): o is Obj => !!o);
  const providers = items.map((o) => str(obj(o.provider)?.name) ?? str(obj(o.provider)?.displayName) ?? "?");
  const item =
    items.find((o) => /draft\s*kings/i.test(str(obj(o.provider)?.name) ?? str(obj(o.provider)?.displayName) ?? "")) ?? null;
  return { item, providers };
}

/** The latest value: "close" when present, else "current". */
const latest = (side: Obj | null) => obj(side?.close) ?? obj(side?.current);

/** PURE. One ESPN event -> labelled DraftKings lines, or withheld markets with reasons. */
export function parseEspnEventLines(event: unknown, labelBy: "school" | "nickname" = "school"): EspnGameLines | null {
  const ev = obj(event);
  const comp = obj(arr(ev?.competitions)[0]);
  if (!ev || !comp) return null;
  const competitors = arr(comp.competitors).map(obj);
  const homeC = competitors.find((c) => str(c?.homeAway) === "home") ?? null;
  const awayC = competitors.find((c) => str(c?.homeAway) === "away") ?? null;
  const home = team(homeC, labelBy);
  const away = team(awayC, labelBy);
  if (!home || !away) return null;

  const stateRaw = str(obj(obj(comp.status)?.type)?.state) ?? str(obj(obj(ev.status)?.type)?.state);
  const out: EspnGameLines = {
    espnEventId: str(ev.id) ?? "?",
    startTimeISO: str(comp.date) ?? str(ev.date),
    status: stateRaw ?? "unknown",
    matchup: `${away.school} @ ${home.school}`,
    neutralSite: comp.neutralSite === true,
    home,
    away,
    provider: null,
    priced: false,
    moneyline: null,
    spread: null,
    total: null,
    withheld: [],
    notes: [],
  };
  if (out.neutralSite) {
    out.notes.push(`Neutral site: "${home.school}" is ESPN's designated home team, not a true home game.`);
  }
  if (out.status === "in") out.notes.push("Game is IN PROGRESS: these are live lines, not pregame.");
  if (out.status === "post") out.notes.push("Game is FINAL: lines shown are closing lines.");

  const { item: dk, providers } = pickDraftKings(arr(comp.odds));
  if (!dk) {
    if (providers.length) out.withheld.push(`No DraftKings line; providers present: ${providers.join(", ")}.`);
    return out;
  }
  out.provider = "DraftKings";

  // The favourite flags, tied to team ids that the odds object repeats.
  const homeTO = obj(dk.homeTeamOdds);
  const awayTO = obj(dk.awayTeamOdds);
  const idCheck = (to: Obj | null, t: EspnTeam, side: string) => {
    const id = str(obj(to?.team)?.id);
    if (id && t.espnId && id !== t.espnId) {
      out.withheld.push(`${side} team id in the odds object (${id}) does not match the ${side} competitor (${t.espnId}); every market withheld.`);
      return false;
    }
    return true;
  };
  if (!idCheck(homeTO, home, "home") || !idCheck(awayTO, away, "away")) return out;
  const homeFav = homeTO?.favorite === true;
  const awayFav = awayTO?.favorite === true;
  const flaggedFav: "home" | "away" | null = homeFav && !awayFav ? "home" : awayFav && !homeFav ? "away" : null;

  // ---- MONEYLINE ----
  let mlFav: "home" | "away" | null = null;
  const ml = obj(dk.moneyline);
  if (ml) {
    const hS = obj(ml.home), aS = obj(ml.away);
    const h = parseAmerican(latest(hS)?.odds), a = parseAmerican(latest(aS)?.odds);
    const rawH = str(latest(hS)?.odds), rawA = str(latest(aS)?.odds);
    if (h === null || a === null) {
      out.withheld.push(`ML not posted (home "${rawH ?? "missing"}", away "${rawA ?? "missing"}").`);
    } else {
      const sum = impliedProbability(h) + impliedProbability(a);
      mlFav = h < a ? "home" : a < h ? "away" : null;
      if (sum < 1.0 || sum > 1.25) {
        out.withheld.push(`ML withheld: ${fmtPrice(h)} / ${fmtPrice(a)} imply ${(sum * 100).toFixed(1)}%, outside a sane 100% to 125% overround.`);
      } else if (flaggedFav && mlFav && flaggedFav !== mlFav) {
        out.withheld.push(`ML withheld: ESPN flags the ${flaggedFav} team as favourite but the shorter price is the ${mlFav} team's.`);
      } else {
        const side = (p: number, s: Obj | null, t: EspnTeam): PricedSide => {
          const o = parseAmerican(obj(s?.open)?.odds);
          return {
            team: t.school,
            americanOdds: fmtPrice(p),
            roundedOdds: roundToNearestTen(p),
            open: o === null ? null : { americanOdds: fmtPrice(o) },
            pickLabel: `${t.school} ML (${roundToNearestTen(p)})`,
          };
        };
        out.moneyline = {
          home: side(h, hS, home),
          away: side(a, aS, away),
          favorite: mlFav === "home" ? home.school : mlFav === "away" ? away.school : "pick'em",
        };
      }
    }
  }

  // ---- SPREAD ----
  const ps = obj(dk.pointSpread);
  if (ps) {
    const hS = obj(ps.home), aS = obj(ps.away);
    const hl = parseLine(latest(hS)?.line), al = parseLine(latest(aS)?.line);
    const ho = parseAmerican(latest(hS)?.odds), ao = parseAmerican(latest(aS)?.odds);
    if (hl === null || al === null || ho === null || ao === null) {
      out.withheld.push(
        `Spread not posted (home "${str(latest(hS)?.line) ?? "missing"}" at "${str(latest(hS)?.odds) ?? "missing"}", away "${str(latest(aS)?.line) ?? "missing"}" at "${str(latest(aS)?.odds) ?? "missing"}").`
      );
    } else {
      const spreadFav: "home" | "away" | null = hl < 0 ? "home" : al < 0 ? "away" : null;
      const favTeam = spreadFav === "home" ? home : spreadFav === "away" ? away : null;
      const details = str(dk.details);
      const detailsAbbr = details ? /^([A-Za-z0-9&.'\- ]+?)\s+[+-]?\d/.exec(details)?.[1]?.trim() ?? null : null;
      if (Math.abs(hl + al) > 1e-9) {
        out.withheld.push(`Spread withheld: home ${fmtLine(hl)} and away ${fmtLine(al)} are not mirror images.`);
      } else if (flaggedFav && spreadFav && flaggedFav !== spreadFav) {
        out.withheld.push(`Spread withheld: ESPN flags the ${flaggedFav} team as favourite but the ${spreadFav} team is laying points.`);
      } else if (mlFav && spreadFav && mlFav !== spreadFav) {
        out.withheld.push(`Spread withheld: the ML favours the ${mlFav} team but the spread favours the ${spreadFav} team.`);
      } else if (favTeam && detailsAbbr && favTeam.abbreviation && detailsAbbr.toUpperCase() !== favTeam.abbreviation.toUpperCase()) {
        out.withheld.push(`Spread withheld: ESPN's summary "${details}" names ${detailsAbbr}, but the side laying points is ${favTeam.abbreviation}.`);
      } else {
        const side = (line: number, p: number, s: Obj | null, t: EspnTeam): PricedSide => {
          const op = obj(s?.open);
          const oLine = parseLine(op?.line), oOdds = parseAmerican(op?.odds);
          return {
            team: t.school,
            line: fmtLine(line),
            americanOdds: fmtPrice(p),
            roundedOdds: roundToNearestTen(p),
            open: oLine === null || oOdds === null ? null : { line: fmtLine(oLine), americanOdds: fmtPrice(oOdds) },
            pickLabel: `${t.school} ${fmtLine(line)} (${roundToNearestTen(p)})`,
          };
        };
        out.spread = {
          home: side(hl, ho, hS, home),
          away: side(al, ao, aS, away),
          favorite: favTeam?.school ?? null,
        };
      }
    }
  }

  // ---- TOTAL ----
  const tt = obj(dk.total);
  if (tt) {
    const oS = obj(tt.over), uS = obj(tt.under);
    const ol = parseLine(latest(oS)?.line), ul = parseLine(latest(uS)?.line);
    const oo = parseAmerican(latest(oS)?.odds), uo = parseAmerican(latest(uS)?.odds);
    const ou = typeof dk.overUnder === "number" ? dk.overUnder : parseLine(dk.overUnder);
    if (ol === null || ul === null || oo === null || uo === null) {
      out.withheld.push(`Total not posted (over "${str(latest(oS)?.line) ?? "missing"}" at "${str(latest(oS)?.odds) ?? "missing"}").`);
    } else if (ol !== ul) {
      out.withheld.push(`Total withheld: over ${ol} and under ${ul} disagree.`);
    } else if (ou !== null && ou !== ol) {
      out.withheld.push(`Total withheld: overUnder ${ou} disagrees with the priced line ${ol}.`);
    } else {
      const side = (word: "OVER" | "UNDER", p: number, s: Obj | null): PricedSide => {
        const op = obj(s?.open);
        const oLine = parseLine(op?.line), oOdds = parseAmerican(op?.odds);
        return {
          line: String(ol),
          americanOdds: fmtPrice(p),
          roundedOdds: roundToNearestTen(p),
          open: oLine === null || oOdds === null ? null : { line: String(oLine), americanOdds: fmtPrice(oOdds) },
          pickLabel: `Total ${word} ${ol} (${roundToNearestTen(p)})`,
        };
      };
      out.total = { over: side("OVER", oo, oS), under: side("UNDER", uo, uS) };
    }
  }

  out.priced = !!(out.moneyline || out.spread || out.total);
  return out;
}

/** PURE. Whole scoreboard payload -> parsed games. Unparseable events are counted, not guessed. */
export function parseEspnScoreboard(payload: unknown, labelBy: "school" | "nickname" = "school"): { games: EspnGameLines[]; unparsed: number } {
  const events = arr(obj(payload)?.events);
  const games: EspnGameLines[] = [];
  let unparsed = 0;
  for (const e of events) {
    const g = parseEspnEventLines(e, labelBy);
    if (g) games.push(g);
    else unparsed++;
  }
  return { games, unparsed };
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/\bst\.?\s/g, "saint ")
    .replace(/[^a-z0-9()]+/g, " ")
    .trim();

/** True when `needle` names this team (school, full name or abbreviation). Exact-word, not substring soup. */
export function teamMatches(t: EspnTeam, needle: string): boolean {
  const n = norm(needle);
  if (!n) return false;
  if (t.abbreviation && n === t.abbreviation.toLowerCase()) return true;
  const school = norm(t.school);
  const full = norm(t.fullName);
  const nick = t.nickname ? norm(t.nickname) : null;
  // Exact label, exact full name, or (NBA) exact nickname only. A prefix match would let
  // "Purdue" hit "Purdue Fort Wayne Mastodons" and "Miami" hit "Miami (OH) RedHawks".
  // CBB nicknames are NOT matched on their own: dozens of schools are "Tigers".
  return school === n || full === n || (nick !== null && nick === school && nick === n);
}

export class EspnLinesError extends Error {}

const ymdCompact = (ymd: string) => ymd.replace(/-/g, "");
const addDays = (ymd: string, d: number) => {
  const [y, m, dd] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, dd! + d)).toISOString().slice(0, 10);
};

/**
 * A Pacific calendar day of games. ESPN's `dates=` is an Eastern-ish calendar day, so a
 * late West Coast tip can sit on the next ESPN date: fetch both and keep only events whose
 * start falls inside the Pacific day, deduplicated by event id.
 */
export async function getEspnLinesForDate(
  espn: Pick<EspnClient, "fetchRawEspn">,
  sport: EspnLinesSport,
  ymd: string
): Promise<{ games: EspnGameLines[]; unparsed: number; urls: string[]; window: { startsAfter: string; startsBefore: string } }> {
  const bounds = slateDayBounds(ymd);
  const dates = [ymd, addDays(ymd, 1)];
  const urls = dates.map((d) => espnScoreboardUrl(sport, ymdCompact(d)));
  const seen = new Map<string, EspnGameLines>();
  let unparsed = 0;
  const errors: string[] = [];
  for (const url of urls) {
    const res = await espn.fetchRawEspn(url);
    if (!res.ok) {
      errors.push(`${url}: ${res.reason}`);
      continue;
    }
    const parsed = parseEspnScoreboard(res.data, sport === "nba" ? "nickname" : "school");
    unparsed += parsed.unparsed;
    for (const g of parsed.games) {
      const t = g.startTimeISO ? Date.parse(g.startTimeISO) : NaN;
      if (Number.isNaN(t)) continue;
      if (t < Date.parse(bounds.startsAfter) || t > Date.parse(bounds.startsBefore)) continue;
      seen.set(g.espnEventId, g);
    }
  }
  if (errors.length === urls.length) throw new EspnLinesError(`ESPN scoreboard unreachable. ${errors.join("; ")}`);
  const games = [...seen.values()].sort((a, b) => (a.startTimeISO ?? "").localeCompare(b.startTimeISO ?? ""));
  return { games, unparsed, urls, window: { startsAfter: bounds.startsAfter, startsBefore: bounds.startsBefore } };
}
