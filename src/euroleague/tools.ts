import axios from "axios";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { slateDayBounds } from "../services/slateDay.js";
import { EUROLEAGUE_SPORT_KEY, parseEuroleagueOdds, teamMatches, euroleagueText } from "./euroleagueLines.js";

/**
 * EUROLEAGUE BASKETBALL TOOLS (The Odds API). ADDED v2.25.0.
 *
 * Self-contained in src/euroleague/, registered by one line in src/index.ts. Zero
 * SportsGameOdds entities. The key lives in a Render environment variable and is
 * never returned, logged or echoed by anything here: only the variable's NAME is.
 *
 * PROVIDER COST, from its v4 docs read 2026-12-10. The free plan is 500 credits a
 * month. /sports and /events are free. /odds costs markets x regions: the three game
 * markets in one region is 3 credits. A response with no events costs nothing.
 *   tkb_euroleague_check   0 credits
 *   tkb_euroleague_lines   3 credits per region (default one region)
 */

export const ODDS_API_BASE = "https://api.the-odds-api.com";
export const ODDS_API_ENV_NAMES = ["ODDS_API_KEY", "THE_ODDS_API_KEY", "THEODDSAPI_KEY", "ODDSAPI_KEY", "THE_ODDS_API"] as const;

/** Which environment variable holds the key. Returns the NAME alongside, never logs the value. */
export function resolveOddsApiKey(env: Record<string, string | undefined>): { key: string | null; envName: string | null } {
  for (const n of ODDS_API_ENV_NAMES) {
    const v = env[n];
    if (typeof v === "string" && v.trim()) return { key: v.trim(), envName: n };
  }
  return { key: null, envName: null };
}

export interface OddsApiUsage {
  remaining: number | null;
  used: number | null;
  last: number | null;
}
export type OddsApiResult = { ok: true; status: number; data: unknown; usage: OddsApiUsage } | { ok: false; status?: number; reason: string; usage?: OddsApiUsage };
export interface OddsApiLike {
  hasKey: boolean;
  envName: string | null;
  get(path: string, params: Record<string, string | undefined>): Promise<OddsApiResult>;
}

const num = (v: unknown): number | null => {
  const n = Number(Array.isArray(v) ? v[0] : v);
  return v !== undefined && v !== null && v !== "" && Number.isFinite(n) ? n : null;
};

/** The real client. The key goes in the x-api-key header, never in the URL. */
export function createOddsApiClient(env: Record<string, string | undefined>): OddsApiLike {
  const { key, envName } = resolveOddsApiKey(env);
  const http = axios.create({ baseURL: ODDS_API_BASE, timeout: 20_000, headers: { Accept: "application/json", ...(key ? { "x-api-key": key } : {}) }, validateStatus: () => true });
  return {
    hasKey: !!key,
    envName,
    async get(path, params) {
      if (!key) return { ok: false, reason: `No Odds API key is set on this server. Add it in Render as ${ODDS_API_ENV_NAMES[0]}.` };
      let res;
      try {
        res = await http.get(path, { params });
      } catch (err) {
        return { ok: false, reason: `Could not reach api.the-odds-api.com from this server (${err instanceof Error ? err.message : String(err)}). Network failure, not a data problem.` };
      }
      const usage: OddsApiUsage = { remaining: num(res.headers?.["x-requests-remaining"]), used: num(res.headers?.["x-requests-used"]), last: num(res.headers?.["x-requests-last"]) };
      if (res.status < 200 || res.status >= 300) {
        const body = res.data && typeof res.data === "object" ? (res.data as Record<string, unknown>) : {};
        const msg = typeof body.message === "string" ? body.message : null;
        const code = typeof body.error_code === "string" ? ` [${body.error_code}]` : "";
        const hint =
          res.status === 401
            ? ` The key in ${envName} was refused: it is invalid, or the month's credits are used up.`
            : res.status === 429
              ? " Rate limited: space requests out by a few seconds."
              : res.status === 422
                ? " The provider rejected a parameter."
                : "";
        return { ok: false, status: res.status, usage, reason: `The Odds API HTTP ${res.status}${code}${msg ? `: ${msg}` : ""}.${hint}` };
      }
      return { ok: true, status: res.status, data: res.data, usage };
    },
  };
}

const text = (t: string, structuredContent?: Record<string, unknown>, isError = false) => ({
  content: [{ type: "text" as const, text: t }],
  ...(structuredContent ? { structuredContent } : {}),
  ...(isError ? { isError: true } : {}),
});
const DAY = 24 * 60 * 60 * 1000;
/** The provider wants ISO 8601 without milliseconds. */
const isoNoMs = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const usageLine = (u?: OddsApiUsage) =>
  u && (u.last !== null || u.remaining !== null)
    ? `Odds API credits: this call ${u.last ?? "?"}, used this month ${u.used ?? "?"}, remaining ${u.remaining ?? "?"}.`
    : "Odds API credits: the provider sent no usage headers on this call.";

const REGIONS = ["us", "eu", "us,eu"] as const;
const CheckInput = z.object({}).strict();
const LinesInput = z
  .object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Optional YYYY-MM-DD, a PACIFIC calendar day. Omit (with no startsAfter) for the next 4 days."),
    startsAfter: z.string().optional().describe("ISO 8601 datetime lower bound. Used when date is omitted."),
    startsBefore: z.string().optional().describe("ISO 8601 datetime upper bound. Used when date is omitted."),
    team: z.string().optional().describe("Optional team name filter (partial, accents and case ignored)."),
    regions: z.enum(REGIONS).optional().describe("Bookmaker regions. us (default, 3 credits): US books, where the house books are. eu (3 credits): European books, reference only. us,eu (6 credits): both."),
  })
  .strict();

export function registerEuroleagueTools(server: McpServer, api: OddsApiLike, clock: () => number = Date.now) {
  server.registerTool(
    "tkb_euroleague_check",
    {
      title: "EuroLeague basketball: is The Odds API key working? (0 credits)",
      description: `Checks the EuroLeague basketball source without spending anything: whether an Odds API key is set on this server and accepted, whether the provider lists EuroLeague as in season, how many games are upcoming, and how many of the month's credits are left. ADDED v2.25.0.

COST: 0 Odds API credits (it calls the provider's two free endpoints) and 0 SportsGameOdds entities.

Run it after the key changes, or when tkb_euroleague_lines returns nothing and you need to know whether that is the calendar, the key or the credits. It never shows the key, only the name of the environment variable holding it.`,
      inputSchema: CheckInput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () => {
      try {
        const head = `EUROLEAGUE (The Odds API) CHECK. Key: ${api.hasKey ? `set in ${api.envName}` : "NOT SET"}. Cost: 0 credits, 0 SGO entities.`;
        if (!api.hasKey) return text(`${head}\nNo Odds API key is set on this server. Add it in Render as ODDS_API_KEY (names also read: ${ODDS_API_ENV_NAMES.slice(1).join(", ")}).`, { keySet: false }, true);
        const sports = await api.get("/v4/sports", { all: "true" });
        if (!sports.ok) return text(`${head}\nThe sports list request failed: ${sports.reason}`, { keySet: true, keyAccepted: false, reason: sports.reason }, true);
        const row = (Array.isArray(sports.data) ? sports.data : []).map((s) => (s && typeof s === "object" ? (s as Record<string, unknown>) : {})).find((s) => s.key === EUROLEAGUE_SPORT_KEY);
        if (!row) return text(`${head}\nKey accepted, but the provider's sports list has no ${EUROLEAGUE_SPORT_KEY}. ${usageLine(sports.usage)}`, { keySet: true, keyAccepted: true, listed: false, usage: sports.usage });
        const events = await api.get(`/v4/sports/${EUROLEAGUE_SPORT_KEY}/events`, { dateFormat: "iso" });
        const usage = events.ok ? events.usage : sports.usage;
        if (!events.ok) return text(`${head}\nKey accepted and EuroLeague is listed (in season: ${row.active === true ? "yes" : "no"}), but the events request failed: ${events.reason}`, { keySet: true, keyAccepted: true, listed: true, reason: events.reason }, true);
        const list = (Array.isArray(events.data) ? events.data : []).map((e) => (e && typeof e === "object" ? (e as Record<string, unknown>) : {}));
        const next = list
          .filter((e) => typeof e.commence_time === "string")
          .sort((a, b) => String(a.commence_time).localeCompare(String(b.commence_time)))
          .slice(0, 8)
          .map((e) => `${e.commence_time} ${e.away_team} at ${e.home_team}`);
        return text(
          `${head}\nVERDICT: WORKING. Key accepted. EuroLeague listed as "${row.title ?? EUROLEAGUE_SPORT_KEY}", in season: ${row.active === true ? "yes" : "no"}.\n` +
            `Upcoming games the provider lists: ${list.length}.${next.length ? `\nNext: ${next.join("; ")}.` : ""}\n` +
            `${usageLine(usage)}\nNext: tkb_euroleague_lines for prices (3 credits per region).`,
          { keySet: true, keyAccepted: true, listed: true, active: row.active === true, upcoming: list.length, usage }
        );
      } catch (err) {
        return text(`EuroLeague check failed: ${err instanceof Error ? err.message : String(err)}`, undefined, true);
      }
    }
  );

  server.registerTool(
    "tkb_euroleague_lines",
    {
      title: "EuroLeague basketball game lines (The Odds API)",
      description: `EuroLeague basketball games in a window with their game lines per sportsbook: moneyline, spread and total. ADDED v2.25.0. Source: The Odds API. ZERO SportsGameOdds entities.

COST: 3 Odds API credits per region (the free plan is 500 a month). One call returns every game in the window, so pull the slate ONCE per run and re-pull once right before publishing. A window with no games costs nothing. The response reports credits used and remaining.

LABELLING GUARANTEES: sides are assigned by matching each outcome's team NAME to the event's own home and away team, never by position; a market needs exactly two outcomes, American prices, a mirrored spread or a single total number, and a sane overround; a book whose moneyline underdog is laying points loses its spread; a market not updated in 12 hours is dropped as stale; a game that has tipped off is WITHHELD. Anything dropped is counted with its reason.

BOOKS: house books (DraftKings, FanDuel, BetMGM, Caesars, Hard Rock, BetRivers, ESPN BET, Bally) are publishable and listed first. Offshore books, pick'em apps, exchanges and prediction markets are blocked. Any other sportsbook appears under OTHER BOOKS as a reference price and is NOT a house book: do not publish from it without the owner's say.

LIMITS: game lines only. No player props, no hit rates and no grading tool for EuroLeague in this build.

Args: date (Pacific day) or startsAfter/startsBefore (default: next 4 days), team, regions (us default | eu | us,eu).`,
      inputSchema: LinesInput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (input: z.infer<typeof LinesInput>) => {
      try {
        const now = clock();
        const regions = REGIONS.includes(input.regions as (typeof REGIONS)[number]) ? input.regions! : "us";
        let fromMs: number;
        let toMs: number;
        let windowNote: string;
        if (input.date) {
          const b = slateDayBounds(input.date);
          fromMs = Date.parse(b.startsAfter);
          toMs = Date.parse(b.startsBefore);
          windowNote = `Pacific day ${input.date}`;
        } else {
          fromMs = input.startsAfter ? Date.parse(input.startsAfter) : now;
          toMs = input.startsBefore ? Date.parse(input.startsBefore) : fromMs + 4 * DAY;
          windowNote = input.startsAfter || input.startsBefore ? "the window given" : "the next 4 days";
        }
        if (Number.isNaN(fromMs) || Number.isNaN(toMs)) return text("startsAfter and startsBefore must be ISO 8601 datetimes.", undefined, true);

        const res = await api.get(`/v4/sports/${EUROLEAGUE_SPORT_KEY}/odds`, {
          regions,
          markets: "h2h,spreads,totals",
          oddsFormat: "american",
          dateFormat: "iso",
          commenceTimeFrom: isoNoMs(fromMs),
          commenceTimeTo: isoNoMs(toMs),
        });
        if (!res.ok) return text(`EuroLeague lines unavailable: ${res.reason}${res.usage ? ` ${usageLine(res.usage)}` : ""}`, { ok: false, reason: res.reason, usage: res.usage }, true);
        if (!Array.isArray(res.data)) return text(`EuroLeague lines unavailable: the provider returned HTTP ${res.status} with a body that is not a list of games. ${usageLine(res.usage)}`, { ok: false, usage: res.usage }, true);

        const parsed = parseEuroleagueOdds(res.data, now);
        const all = parsed.games;
        const games = input.team ? all.filter((g) => teamMatches(g, input.team!)) : all;
        const priced = games.filter((g) => g.priced).length;
        const head =
          `EuroLeague, ${windowNote} (${isoNoMs(fromMs)} to ${isoNoMs(toMs)}), regions ${regions}: ${all.length} games returned` +
          (input.team ? `, ${games.length} matching "${input.team}"` : "") +
          `, ${priced} with a publishable house-book line. ${usageLine(res.usage)} SGO cost: 0 entities.` +
          (parsed.unparsed ? ` ${parsed.unparsed} events could not be parsed and are not shown.` : "") +
          `\nSource: The Odds API, real book prices, each row one named book. Prices shown are house-rounded to the nearest 10; exact prices are in the structured output. Re-pull right before publishing.`;
        const base = { source: "The Odds API", sportKey: EUROLEAGUE_SPORT_KEY, regions, from: isoNoMs(fromMs), to: isoNoMs(toMs), usage: res.usage };

        if (!all.length) {
          return text(`${head}\nNo EuroLeague game in this window. An empty window costs no credits. EuroLeague plays mostly Tuesday to Friday; tkb_euroleague_check lists the next games for free.`, { ...base, games: [] });
        }
        if (!games.length) return text(`${head}\nNo game in this window involves "${input.team}". Games returned: ${all.map((g) => g.matchup).join("; ")}.`, { ...base, games: [] });
        return text(`${head}\n\n${games.map((g) => euroleagueText(g)).join("\n")}`, { ...base, gamesReturned: all.length, pricedCount: priced, unparsed: parsed.unparsed, games });
      } catch (err) {
        return text(`EuroLeague lines unavailable: ${err instanceof Error ? err.message : String(err)}`, undefined, true);
      }
    }
  );
}
