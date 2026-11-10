import { roundToNearestTen } from "../services/oddsPricing.js";

/**
 * TENNIS MATCH-WINNER LINES FROM MOVIODDS (bet365). ADDED v2.21.0. PURE.
 *
 * LABELLING IS THE JOB, same standard as the ESPN lines (v2.20.4). A match winner is
 * published only when:
 *   - the group is the match-winner group: 83 pre-match ("To Win Match"), 67 in play;
 *   - there are exactly two live (not suspended) selections in ONE market;
 *   - each selection's label is exactly one of the two players (home or away), and the
 *     two labels map to different players. bet365 labels tennis selections with the
 *     player name, doubles with "Name/Name" (provider sample: Pearce/Yamakita v
 *     Kamper/Kruger). A selection that maps to neither player, or both selections
 *     mapping to the same player, withholds the market;
 *   - both decimal prices are above 1.0 and their implied probabilities sum to a sane
 *     overround (100% to 125%);
 *   - the market is not flagged stale (group_status[group].stale) and the match was
 *     priced recently (polled_at vs server_time within MAX_PRICE_AGE_MIN).
 * Anything else is WITHHELD with the reason. Never repaired, never guessed.
 */

export const MAX_PRICE_AGE_MIN = 30;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Decimal to American, integer. 2.2 -> +120, 1.6153846 -> -162, 2.0 -> +100. */
export function decimalToAmerican(d: number): number | null {
  if (!Number.isFinite(d) || d <= 1) return null;
  return d >= 2 ? Math.round((d - 1) * 100) : -Math.round(100 / (d - 1));
}

const fmtPrice = (n: number) => (n > 0 ? `+${n}` : String(n));

export type TennisTour = "ATP" | "WTA" | "Challenger" | "ITF" | "UTR" | "Other";

/**
 * Tour from bet365's league text. HEURISTIC, the provider has no tour field. Provider
 * samples: "Challenger Palermo", "WTA Beijing WD", "W50 Heraklion", "W15 Nashville WD".
 * ITF events are "M15", "W50" and similar.
 */
export function classifyTour(league: string | null): TennisTour {
  const l = (league ?? "").trim();
  if (/^utr\b|\butr pro\b/i.test(l)) return "UTR";
  if (/challenger/i.test(l)) return "Challenger";
  if (/^wta\b/i.test(l)) return "WTA";
  if (/^atp\b/i.test(l)) return "ATP";
  if (/^itf\b|^[mw]\s?\d{2,3}\b/i.test(l)) return "ITF";
  return "Other";
}

/** Doubles when the league says so ("WD", "MD", "XD", "Doubles") or a player is "A/B". */
export function isDoubles(league: string | null, home: string, away: string): boolean {
  return /\b(md|wd|xd)\b|doubles/i.test(league ?? "") || home.includes("/") || away.includes("/");
}

const norm = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9/]+/g, " ")
    .trim();

export interface TennisSide {
  player: string;
  americanOdds: string;
  roundedOdds: string;
  decimal: number;
  pickLabel: string;
}

export interface TennisMatchLine {
  matchId: string;
  matchup: string; // "Home vs Away" in bet365's own order. Tennis has no real home side.
  home: string;
  away: string;
  league: string | null;
  tour: TennisTour;
  doubles: boolean;
  kickoffUtc: string | null;
  kickoffEstimated: boolean;
  inPlay: boolean;
  score: string | null;
  polledAt: string | null;
  priceAgeMinutes: number | null;
  priced: boolean;
  moneyline: { home: TennisSide; away: TennisSide; favorite: string | null } | null;
  marketGroup: string | null;
  withheld: string[];
  notes: string[];
}

function side(player: string, d: number): TennisSide {
  const a = decimalToAmerican(d)!;
  const r = roundToNearestTen(a);
  return { player, americanOdds: fmtPrice(a), roundedOdds: r, decimal: d, pickLabel: `${player} ML (${r})` };
}

/** PURE. One MoviOdds match object -> labelled match-winner line, or withheld reasons. */
export function parseTennisMatch(match: unknown, serverTime: string | null): TennisMatchLine | null {
  const m = obj(match);
  if (!m) return null;
  const id = str(m.id);
  const home = str(m.home);
  const away = str(m.away);
  if (!id || !home || !away) return null;
  const league = str(m.league);
  const inPlay = m.in_play === true;
  const polledAt = str(m.polled_at);
  const out: TennisMatchLine = {
    matchId: id,
    matchup: `${home} vs ${away}`,
    home,
    away,
    league,
    tour: classifyTour(league),
    doubles: isDoubles(league, home, away),
    kickoffUtc: str(m.kickoff_utc),
    kickoffEstimated: m.kickoff_estimated === true,
    inPlay,
    score: str(m.score),
    polledAt,
    priceAgeMinutes: null,
    priced: false,
    moneyline: null,
    marketGroup: null,
    withheld: [],
    notes: [],
  };
  if (inPlay) out.notes.push(`IN PLAY${out.score ? ` (${out.score})` : ""}: live price, not pre-match.`);
  if (out.kickoffEstimated) out.notes.push("Start time is estimated by the provider.");

  // Freshness.
  if (polledAt && serverTime) {
    const age = (Date.parse(serverTime) - Date.parse(polledAt)) / 60_000;
    if (Number.isFinite(age)) out.priceAgeMinutes = Math.max(0, Math.round(age));
  }

  const group = inPlay ? "67" : "83";
  const quotes = arr(m.quotes)
    .map(obj)
    .filter((q): q is Obj => !!q && str(q.group_id) === group);
  out.marketGroup = group;
  if (!quotes.length) {
    out.withheld.push(`No match-winner market (group ${group}) posted.`);
    return out;
  }
  const status = obj(obj(m.group_status)?.[group]);
  if (status?.stale === true) {
    out.withheld.push(`Match-winner market flagged STALE by the provider (unconfirmed for 30+ minutes).`);
    return out;
  }
  if (!polledAt) {
    out.withheld.push("Match has never been priced (no polled_at).");
    return out;
  }
  if (out.priceAgeMinutes !== null && out.priceAgeMinutes > MAX_PRICE_AGE_MIN) {
    out.withheld.push(`Price is ${out.priceAgeMinutes} minutes old (limit ${MAX_PRICE_AGE_MIN}).`);
    return out;
  }

  // One market only.
  const marketIds = [...new Set(quotes.map((q) => str(q.market_id) ?? ""))];
  if (marketIds.length !== 1) {
    out.withheld.push(`Match-winner group has ${marketIds.length} markets; expected 1.`);
    return out;
  }
  const live = quotes.filter((q) => q.suspended !== true);
  if (live.length !== 2) {
    out.withheld.push(
      quotes.length === 2 && live.length < 2
        ? "Match-winner market is SUSPENDED."
        : `Match-winner market has ${live.length} live selections; expected 2.`
    );
    return out;
  }
  const gname = str(live[0]!.group_name);
  if (gname && !/to win/i.test(gname)) {
    out.withheld.push(`Group ${group} is named "${gname}", not a match-winner market.`);
    return out;
  }

  // Map labels to players.
  const nh = norm(home), na = norm(away);
  const mapped = live.map((q) => {
    const l = norm(str(q.label) ?? "");
    return { q, who: l === nh ? "home" : l === na ? "away" : null, label: str(q.label) };
  });
  if (mapped.some((x) => x.who === null) || mapped[0]!.who === mapped[1]!.who) {
    out.withheld.push(
      `Selection labels (${mapped.map((x) => `"${x.label ?? "?"}"`).join(", ")}) do not map one-to-one to the players "${home}" and "${away}".`
    );
    return out;
  }
  const hq = mapped.find((x) => x.who === "home")!.q;
  const aq = mapped.find((x) => x.who === "away")!.q;
  const hd = typeof hq.odds_dec === "number" ? hq.odds_dec : Number(hq.odds_dec);
  const ad = typeof aq.odds_dec === "number" ? aq.odds_dec : Number(aq.odds_dec);
  if (!(hd > 1) || !(ad > 1) || !Number.isFinite(hd) || !Number.isFinite(ad)) {
    out.withheld.push(`Prices not usable (home ${String(hq.odds_dec)}, away ${String(aq.odds_dec)}).`);
    return out;
  }
  const overround = 1 / hd + 1 / ad;
  if (overround < 1.0 || overround > 1.25) {
    out.withheld.push(`Prices ${hd} / ${ad} imply ${(overround * 100).toFixed(1)}%, outside a sane 100% to 125% overround.`);
    return out;
  }
  out.moneyline = {
    home: side(home, hd),
    away: side(away, ad),
    favorite: hd < ad ? home : ad < hd ? away : null,
  };
  out.priced = true;
  return out;
}

export function parseTennisBoard(payload: unknown): { serverTime: string | null; matches: TennisMatchLine[]; unparsed: number; warming: boolean } {
  const root = obj(payload);
  const serverTime = str(root?.server_time) ?? str(root?.generated_at);
  const matches: TennisMatchLine[] = [];
  let unparsed = 0;
  for (const m of arr(root?.matches)) {
    const sport = str(obj(m)?.sport);
    if (sport && sport !== "tennis") continue;
    const p = parseTennisMatch(m, serverTime);
    if (p) matches.push(p);
    else unparsed++;
  }
  return { serverTime, matches, unparsed, warming: root?.warming === true };
}

/** Exact player match (accent and case insensitive). For doubles, either partner's surname-free full name won't match; pass the pair or one full name. */
export function playerMatches(line: TennisMatchLine, needle: string): boolean {
  const n = norm(needle);
  if (!n) return false;
  // Each player once; a doubles pair adds its two partners ("A/B" -> "A/B", "A", "B").
  const names = [...new Set([line.home, line.away].flatMap((p) => (p.includes("/") ? [p, ...p.split("/")] : [p])).map(norm))];
  if (names.includes(n)) return true;
  // Surname only ("Sinner") when it is the last word of exactly one player.
  const surnames = names.map((x) => x.split(" ").pop()!);
  return !n.includes(" ") && surnames.filter((s) => s === n).length === 1;
}

/** PURE. First and latest points of a /history response per selection label. */
export function summarizeHistory(payload: unknown): Map<string, { open: number; latest: number; moves: number }> {
  const out = new Map<string, { open: number; latest: number; moves: number }>();
  for (const p of arr(obj(payload)?.points)) {
    const o = obj(p);
    const label = str(o?.label);
    const d = typeof o?.odds_dec === "number" ? o.odds_dec : NaN;
    if (!label || !(d > 1)) continue;
    const cur = out.get(label);
    if (!cur) out.set(label, { open: d, latest: d, moves: 0 });
    else {
      if (d !== cur.latest) cur.moves++;
      cur.latest = d;
    }
  }
  return out;
}
