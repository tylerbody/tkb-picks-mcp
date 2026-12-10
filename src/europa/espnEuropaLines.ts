import { parseAmerican, parseLine } from "../services/espnLines.js";
import { roundToNearestTen, impliedProbability } from "../services/oddsPricing.js";

/**
 * EUROPA LEAGUE MATCH LINES FROM ESPN (DRAFTKINGS). ADDED v2.23.0. PURE.
 *
 * WHY. Measured 2026-12-09 on the Rookie SportsGameOdds key: SGO refuses the league
 * outright ("The leagueID UEFA_EUROPA_LEAGUE is unavailable at your current
 * subscription tier"). ESPN's scoreboard for `soccer/uefa.europa` is free, needs no key,
 * costs zero SGO entities, and answered HTTP 200 from Render the same evening. It
 * carries one DraftKings odds object per match.
 *
 * THE SHAPE, read 2026-12-09 from TSG Hoffenheim at Anderlecht (event 401915511). It is
 * the basketball shape services/espnLines.ts documents, plus a draw:
 *   competitions[0].odds[0] = {
 *     provider: { id: "100", name: "DraftKings" }, details: "TSG +150", overUnder: 3.5,
 *     drawOdds:    { moneyLine: 280 },
 *     moneyline:   { home: { open: {odds}, close: {odds} }, away: {...}, draw: {...} },
 *     pointSpread: { home: { open: {line, odds}, close: {line, odds} }, away: {...} },
 *     total:       { over: { open: {line, odds}, close: {line, odds} }, under: {...} } }
 * "close" is the latest number ESPN has, "open" the opener. homeTeamOdds/awayTeamOdds
 * were not confirmed on the soccer payload, so the team-id cross-check runs only when
 * they are present.
 *
 * LABELLING IS THE JOB. Sides are tied to teams by the competitor's own `homeAway`,
 * never by array position. A market is published only when:
 *   - the match is pre-match (ESPN state "pre");
 *   - the provider is DraftKings;
 *   - 3-way: home, draw and away all parse, they sum to a sane overround (100% to 125%),
 *     `drawOdds.moneyLine` agrees with the draw price when present, and when `details`
 *     reads "ABBR +150" that team's price is that number;
 *   - spread: the two numbers mirror, both prices parse, sane overround, and the side
 *     laying goals is not the moneyline underdog;
 *   - total: over and under carry one number, which equals `overUnder` when present.
 * Anything else is WITHHELD with the reason. Never repaired.
 *
 * WHAT IT IS NOT. One book (DraftKings), no timestamp in the payload: re-pull right
 * before publishing. No player props, no team totals, no both teams to score.
 */

export const ESPN_EUROPA_HOST = "https://site.web.api.espn.com";
export const MIN_OVERROUND = 1.0;
export const MAX_OVERROUND = 1.25;

export function europaScoreboardUrl(yyyymmdd: string): string {
  return `${ESPN_EUROPA_HOST}/apis/site/v2/sports/soccer/uefa.europa/scoreboard?dates=${yyyymmdd}&limit=200`;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const fmt = (n: number) => (n > 0 ? `+${n}` : String(n));
const fmtLine = (n: number) => (n > 0 ? `+${n}` : n === 0 ? "PK" : String(n));
const latest = (side: Obj | null) => obj(side?.close) ?? obj(side?.current);

export interface EspnPrice {
  americanOdds: string;
  roundedOdds: string;
  /** The opening price, when ESPN carries one. */
  open: string | null;
}

export interface EspnEuropaMatch {
  espnEventId: string;
  startsAt: string | null;
  state: string;
  home: string;
  away: string;
  matchup: string;
  provider: string | null;
  threeWay: { home: EspnPrice; draw: EspnPrice; away: EspnPrice; overroundPct: number } | null;
  /** `line` is the HOME side's number. */
  spread: { line: string; home: EspnPrice; away: EspnPrice } | null;
  total: { line: string; over: EspnPrice; under: EspnPrice } | null;
  priced: boolean;
  withheld: string[];
}

interface Team {
  id: string | null;
  name: string;
  abbreviation: string | null;
}

function teamOf(c: Obj | null): Team | null {
  const t = obj(c?.team);
  const name = str(t?.displayName) ?? str(t?.name) ?? str(t?.shortDisplayName);
  if (!name) return null;
  return { id: str(t?.id) ?? str(c?.id), name, abbreviation: str(t?.abbreviation) };
}

const sane = (sum: number) => sum >= MIN_OVERROUND && sum <= MAX_OVERROUND;
const price = (p: number, side: Obj | null): EspnPrice => {
  const o = parseAmerican(obj(side?.open)?.odds);
  return { americanOdds: fmt(p), roundedOdds: roundToNearestTen(p), open: o === null ? null : fmt(o) };
};

/** PURE. One ESPN event to labelled DraftKings lines, or withheld markets with reasons. */
export function parseEspnEuropaEvent(event: unknown): EspnEuropaMatch | null {
  const ev = obj(event);
  const comp = obj(arr(ev?.competitions)[0]);
  if (!ev || !comp) return null;
  const competitors = arr(comp.competitors).map(obj);
  const home = teamOf(competitors.find((c) => str(c?.homeAway) === "home") ?? null);
  const away = teamOf(competitors.find((c) => str(c?.homeAway) === "away") ?? null);
  if (!home || !away) return null;

  const state = str(obj(obj(comp.status)?.type)?.state) ?? str(obj(obj(ev.status)?.type)?.state) ?? "unknown";
  const out: EspnEuropaMatch = {
    espnEventId: str(ev.id) ?? "?",
    startsAt: str(comp.date) ?? str(ev.date),
    state,
    home: home.name,
    away: away.name,
    matchup: `${home.name} vs ${away.name}`,
    provider: null,
    threeWay: null,
    spread: null,
    total: null,
    priced: false,
    withheld: [],
  };

  if (state !== "pre") {
    out.withheld.push(
      state === "in" ? "The match is in progress: prices are live, not pre-match." : state === "post" ? "The match has finished: prices are closing lines." : `Match state is "${state}", not pre-match.`
    );
    return out;
  }

  const items = arr(comp.odds).map(obj).filter((o): o is Obj => !!o);
  const providerName = (o: Obj) => str(obj(o.provider)?.name) ?? str(obj(o.provider)?.displayName) ?? "?";
  const dk = items.find((o) => /draft\s*kings/i.test(providerName(o))) ?? null;
  if (!dk) {
    out.withheld.push(items.length ? `No DraftKings line; providers present: ${items.map(providerName).join(", ")}.` : "No odds posted on ESPN for this match yet.");
    return out;
  }
  out.provider = "DraftKings";

  for (const [key, t, side] of [["homeTeamOdds", home, "home"], ["awayTeamOdds", away, "away"]] as const) {
    const id = str(obj(obj(dk[key])?.team)?.id);
    if (id && t.id && id !== t.id) {
      out.withheld.push(`The ${side} team id inside the odds object (${id}) does not match the ${side} competitor (${t.id}); every market withheld.`);
      return out;
    }
  }

  // ---- THREE-WAY MONEYLINE ----
  let mlFav: "home" | "away" | null = null;
  const ml = obj(dk.moneyline);
  if (ml) {
    const hS = obj(ml.home), aS = obj(ml.away), dS = obj(ml.draw);
    const h = parseAmerican(latest(hS)?.odds), a = parseAmerican(latest(aS)?.odds), d = parseAmerican(latest(dS)?.odds);
    if (h === null || a === null || d === null) {
      out.withheld.push(`3-way ML not posted (home "${str(latest(hS)?.odds) ?? "missing"}", draw "${str(latest(dS)?.odds) ?? "missing"}", away "${str(latest(aS)?.odds) ?? "missing"}").`);
    } else {
      mlFav = h < a ? "home" : a < h ? "away" : null;
      const sum = impliedProbability(h) + impliedProbability(a) + impliedProbability(d);
      const drawCheck = parseAmerican(obj(dk.drawOdds)?.moneyLine);
      const det = /^([A-Za-z0-9&.'-]{2,6})\s+([+-]\d{3,6}|EVEN|EV)$/i.exec(str(dk.details) ?? "");
      const detTeams = det ? [home, away].filter((t) => t.abbreviation && t.abbreviation.toUpperCase() === det[1]!.toUpperCase()) : [];
      const detPrice = det ? parseAmerican(det[2]) : null;
      if (!sane(sum)) {
        out.withheld.push(`3-way ML withheld: ${fmt(h)} / ${fmt(d)} / ${fmt(a)} imply ${(sum * 100).toFixed(1)}%, outside a sane 100% to 125% overround.`);
      } else if (drawCheck !== null && drawCheck !== d) {
        out.withheld.push(`3-way ML withheld: the draw price ${fmt(d)} disagrees with drawOdds ${fmt(drawCheck)}.`);
      } else if (detTeams.length === 1 && detPrice !== null && detPrice !== (detTeams[0] === home ? h : a)) {
        out.withheld.push(`3-way ML withheld: ESPN's summary "${str(dk.details)}" gives ${detTeams[0]!.name} ${fmt(detPrice)}, but that side's price reads ${fmt(detTeams[0] === home ? h : a)}.`);
      } else {
        out.threeWay = { home: price(h, hS), draw: price(d, dS), away: price(a, aS), overroundPct: Math.round(sum * 1000) / 10 };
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
      out.withheld.push("Spread not posted.");
    } else {
      const spreadFav: "home" | "away" | null = hl < 0 ? "home" : al < 0 ? "away" : null;
      const sum = impliedProbability(ho) + impliedProbability(ao);
      if (Math.abs(hl + al) > 1e-9) {
        out.withheld.push(`Spread withheld: home ${fmtLine(hl)} and away ${fmtLine(al)} are not mirror images.`);
      } else if (!sane(sum)) {
        out.withheld.push(`Spread withheld: ${fmt(ho)} / ${fmt(ao)} imply ${(sum * 100).toFixed(1)}%, outside a sane 100% to 125% overround.`);
      } else if (mlFav && spreadFav && mlFav !== spreadFav) {
        out.withheld.push(`Spread withheld: the moneyline favours the ${mlFav} team but the ${spreadFav} team is laying goals.`);
      } else {
        out.spread = { line: fmtLine(hl), home: price(ho, hS), away: price(ao, aS) };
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
      out.withheld.push("Total not posted.");
    } else if (ol !== ul) {
      out.withheld.push(`Total withheld: over ${ol} and under ${ul} disagree.`);
    } else if (ou !== null && ou !== ol) {
      out.withheld.push(`Total withheld: overUnder ${ou} disagrees with the priced line ${ol}.`);
    } else if (!sane(impliedProbability(oo) + impliedProbability(uo))) {
      out.withheld.push(`Total withheld: ${fmt(oo)} / ${fmt(uo)} are outside a sane 100% to 125% overround.`);
    } else {
      out.total = { line: String(ol), over: price(oo, oS), under: price(uo, uS) };
    }
  }

  out.priced = !!(out.threeWay || out.spread || out.total);
  if (!out.priced && !out.withheld.length) out.withheld.push("DraftKings is listed but carries no moneyline, spread or total on this match.");
  return out;
}

/** PURE. Whole scoreboard payload to parsed matches. Unparseable events are counted. */
export function parseEspnEuropaScoreboard(payload: unknown): { matches: EspnEuropaMatch[]; unparsed: number; leagueName: string | null } {
  const root = obj(payload);
  const league = obj(arr(root?.leagues)[0]);
  const matches: EspnEuropaMatch[] = [];
  let unparsed = 0;
  for (const e of arr(root?.events)) {
    const m = parseEspnEuropaEvent(e);
    if (m) matches.push(m);
    else unparsed++;
  }
  return { matches, unparsed, leagueName: str(league?.name) ?? str(league?.abbreviation) };
}

export function espnEuropaText(m: EspnEuropaMatch): string {
  const top = `${m.startsAt ?? "start ?"} | ${m.matchup} | espn ${m.espnEventId}`;
  const rows: string[] = [];
  if (m.threeWay) {
    const t = m.threeWay;
    const opened = t.home.open && t.draw.open && t.away.open ? ` (opened ${t.home.open} / ${t.draw.open} / ${t.away.open})` : "";
    rows.push(`3-way ML, regulation: ${m.home} ${t.home.roundedOdds} / Draw ${t.draw.roundedOdds} / ${m.away} ${t.away.roundedOdds}${opened}`);
  }
  if (m.spread) {
    const awayLine = m.spread.line === "PK" ? "PK" : m.spread.line.startsWith("-") ? `+${m.spread.line.slice(1)}` : `-${m.spread.line.slice(1)}`;
    rows.push(`Spread: ${m.home} ${m.spread.line} (${m.spread.home.roundedOdds}) / ${m.away} ${awayLine} (${m.spread.away.roundedOdds})`);
  }
  if (m.total) rows.push(`Total goals ${m.total.line}: over ${m.total.over.roundedOdds} / under ${m.total.under.roundedOdds}`);
  for (const w of m.withheld) rows.push(`WITHHELD: ${w}`);
  return `${top}\n${rows.map((r) => `  ${r}`).join("\n")}`;
}

// ---------------------------------------------------------------------------
// bet365 (MoviOdds) coverage summary for tkb_europa_bet365_check. PURE.
// ---------------------------------------------------------------------------

/** Group ids the provider's market page names as soccer PLAYER props, read 2026-12-09. */
export const MOVI_PLAYER_PROP_GROUPS: Record<string, string> = { "50921": "Player Shots", "50920": "Player Shots On Target" };
const PLAYER_PROP_NAME = /player|goalscorer|scorer|to score|assist|goalkeeper|keeper saves|to be carded|to be booked/i;

/** League names in a /catalog payload, with fixture counts. Field names are read defensively. */
export function catalogLeagues(payload: unknown): { leagues: Record<string, number>; fixtures: number; firstFixtureKeys: string[] } {
  const fx = arr(obj(payload)?.fixtures ?? obj(payload)?.matches);
  const leagues: Record<string, number> = {};
  for (const f of fx) {
    const o = obj(f);
    const name = str(o?.league) ?? str(o?.league_name) ?? str(o?.competition) ?? str(obj(o?.league)?.name);
    if (name) leagues[name] = (leagues[name] ?? 0) + 1;
  }
  return { leagues, fixtures: fx.length, firstFixtureKeys: Object.keys(obj(fx[0]) ?? {}) };
}

/** Europa League proper: not the Conference League, not qualifying-only naming tricks. */
export function isEuropaLeagueName(name: string): boolean {
  return /europa league/i.test(name) && !/conference/i.test(name);
}

export interface MoviGroupSummary {
  groupId: string;
  groupName: string;
  quotes: number;
  matches: number;
  playerProp: boolean;
  sampleLabel: string | null;
}

/** What an /odds payload carries, by market group. */
export function summarizeMoviOdds(payload: unknown): { matches: number; matchesWithQuotes: number; quotes: number; groups: MoviGroupSummary[]; sampleMatches: string[] } {
  const ms = arr(obj(payload)?.matches);
  const by = new Map<string, MoviGroupSummary & { seen: Set<number> }>();
  let quotes = 0;
  let withQuotes = 0;
  const sampleMatches: string[] = [];
  ms.forEach((m, i) => {
    const o = obj(m);
    const qs = arr(o?.quotes);
    if (qs.length) withQuotes++;
    if (sampleMatches.length < 6) sampleMatches.push(`${str(o?.home) ?? "?"} vs ${str(o?.away) ?? "?"} (${str(o?.league) ?? "league ?"}, ${qs.length} quotes)`);
    for (const q of qs) {
      const qo = obj(q);
      const id = str(qo?.group_id) ?? "?";
      const name = str(qo?.group_name) ?? "?";
      quotes++;
      let g = by.get(id);
      if (!g) by.set(id, (g = { groupId: id, groupName: name, quotes: 0, matches: 0, playerProp: id in MOVI_PLAYER_PROP_GROUPS || PLAYER_PROP_NAME.test(name), sampleLabel: str(qo?.label), seen: new Set() }));
      g.quotes++;
      g.seen.add(i);
    }
  });
  const groups = [...by.values()].map(({ seen, ...g }) => ({ ...g, matches: seen.size })).sort((a, b) => Number(b.playerProp) - Number(a.playerProp) || b.quotes - a.quotes);
  return { matches: ms.length, matchesWithQuotes: withQuotes, quotes, groups, sampleMatches };
}
