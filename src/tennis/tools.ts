import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { slateDayBounds } from "../services/slateDay.js";
import type { MoviOddsClient } from "./moviOddsClient.js";
import {
  parseTennisBoard,
  playerMatches,
  summarizeHistory,
  type TennisMatchLine,
  type TennisTour,
} from "./tennisMoneyline.js";

/**
 * TENNIS TOOLS (bet365 via MoviOdds). ADDED v2.21.0.
 * Separate from tkb_get_odds' sport="atp"/"wta" SportsGameOdds path, which is untouched.
 */

const TOURS = ["ATP", "WTA", "Challenger", "ITF", "UTR", "Other"] as const;

const BoardInput = z
  .object({
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .describe("Optional YYYY-MM-DD, a PACIFIC calendar day. Keeps matches starting inside it. Omit for everything bet365 has up."),
    tours: z
      .array(z.enum(TOURS))
      .optional()
      .describe("Optional tour filter from bet365's league text (heuristic): ATP, WTA, Challenger, ITF, UTR, Other. Grand Slams fall under ATP/WTA or Other depending on bet365's naming; check the league field."),
    players: z.array(z.string()).optional().describe("Optional player names (full name, or a surname unique on the board)."),
    includeDoubles: z.boolean().default(false).describe("Include doubles. Off by default."),
    includeInPlay: z.boolean().default(false).describe("Include matches already in play (live prices). Off by default: picks are pre-match."),
    includeUnpriced: z.boolean().default(false).describe("Also list matches with no publishable line, with the reason."),
    site: z.enum(["com", "com.au"]).default("com").describe("bet365 board to read. Default com (bet365.com); the provider's own default is com.au."),
    limit: z.number().int().min(1).max(300).default(80).describe("Max matches returned."),
  })
  .strict();

const OneInput = z
  .object({
    player: z.string().optional().describe("A player in the match (full name or unique surname)."),
    matchId: z.string().optional().describe("MoviOdds match id from tkb_tennis_matches."),
    includeMovement: z.boolean().default(true).describe("Add the opening price and number of moves from the provider's price history (one extra request)."),
    site: z.enum(["com", "com.au"]).default("com"),
  })
  .strict();

const line = (m: TennisMatchLine) => {
  const ml = m.moneyline
    ? `${m.moneyline.home.player} ${m.moneyline.home.roundedOdds} / ${m.moneyline.away.player} ${m.moneyline.away.roundedOdds}`
    : `WITHHELD: ${m.withheld.join(" ")}`;
  const flags = [m.tour, m.doubles ? "DOUBLES" : "", m.inPlay ? "IN PLAY" : ""].filter(Boolean).join(",");
  return `${m.kickoffUtc ?? "start ?"} | ${m.matchup} | ${m.league ?? "?"} [${flags}] | ${ml} | id ${m.matchId}`;
};

const CAVEAT =
  "Source: bet365 via MoviOdds (one book). Prices are decimal converted to American and house-rounded. No uptime guarantee from the provider: re-pull right before publishing.";

async function loadBoard(movi: MoviOddsClient, site: "com" | "com.au") {
  const res = await movi.tennisBoard({ site });
  if (!res.ok) throw new Error(res.reason);
  return parseTennisBoard(res.data);
}

export function registerTennisTools(server: McpServer, movi: MoviOddsClient) {
  server.registerTool(
    "tkb_tennis_matches",
    {
      title: "Tennis match-winner lines (bet365 via MoviOdds)",
      description: `Every tennis match bet365 has up, with the match-winner (ML) price for both players. ADDED v2.21.0. Tennis only, one book (bet365), via MoviOdds.

USE THIS for tennis ML. It is separate from tkb_get_odds sport="atp"/"wta" (SportsGameOdds), which still works as before.

LABELLING GUARANTEES: a price is returned only when the match-winner market has exactly two live selections whose labels are exactly the two players, the market is not flagged stale, the match was priced in the last 30 minutes, and the two prices form a sane overround. Otherwise the match is WITHHELD with the reason. Each side carries a ready pickLabel ("Jannik Sinner ML (-250)"), the American price and the house-rounded price.

Tour (ATP, WTA, Challenger, ITF, UTR, Other) is read from bet365's league name: a heuristic, so check the league field when it matters. Doubles and in-play matches are excluded by default.

Args: date (Pacific day, optional), tours, players, includeDoubles, includeInPlay, includeUnpriced, site (default com), limit.`,
      inputSchema: BoardInput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (input: z.infer<typeof BoardInput>) => {
      try {
        const board = await loadBoard(movi, input.site);
        let ms = board.matches;
        const dropped: Record<string, number> = {};
        const drop = (k: string) => (dropped[k] = (dropped[k] ?? 0) + 1);
        if (input.date) {
          const b = slateDayBounds(input.date);
          ms = ms.filter((m) => {
            const t = m.kickoffUtc ? Date.parse(m.kickoffUtc) : NaN;
            if (Number.isNaN(t)) return drop("no start time"), false;
            const keep = t >= Date.parse(b.startsAfter) && t <= Date.parse(b.startsBefore);
            if (!keep) drop("outside date");
            return keep;
          });
        }
        ms = ms.filter((m) => (input.includeDoubles || !m.doubles ? true : (drop("doubles"), false)));
        ms = ms.filter((m) => (input.includeInPlay || !m.inPlay ? true : (drop("in play"), false)));
        if (input.tours?.length) ms = ms.filter((m) => (input.tours!.includes(m.tour as TennisTour) ? true : (drop("other tour"), false)));
        const notFound: string[] = [];
        if (input.players?.length) {
          const keep = new Set<TennisMatchLine>();
          for (const p of input.players) {
            const hits = ms.filter((m) => playerMatches(m, p));
            if (!hits.length) notFound.push(p);
            hits.forEach((h) => keep.add(h));
          }
          ms = ms.filter((m) => keep.has(m));
        }
        ms.sort((a, b) => (a.kickoffUtc ?? "9").localeCompare(b.kickoffUtc ?? "9"));
        const priced = ms.filter((m) => m.priced);
        const unpriced = ms.filter((m) => !m.priced);
        const shown = (input.includeUnpriced ? [...priced, ...unpriced] : priced).slice(0, input.limit);
        const header =
          `Tennis (bet365 board ${input.site}): ${board.matches.length} matches on the board, ${ms.length} after filters, ` +
          `${priced.length} with a publishable ML, ${unpriced.length} withheld.` +
          (Object.keys(dropped).length ? ` Filtered out: ${Object.entries(dropped).map(([k, v]) => `${k} ${v}`).join(", ")}.` : "") +
          (notFound.length ? ` NOT FOUND: ${notFound.join(", ")}.` : "") +
          (board.warming ? " Provider is WARMING after a restart: the board may be incomplete." : "") +
          (shown.length < (input.includeUnpriced ? ms.length : priced.length) ? ` Showing ${shown.length} (limit).` : "") +
          `\n${CAVEAT}`;
        return {
          content: [{ type: "text" as const, text: `${header}\n\n${shown.map(line).join("\n") || "(none)"}` }],
          structuredContent: {
            source: "bet365 via MoviOdds",
            site: input.site,
            serverTime: board.serverTime,
            boardCount: board.matches.length,
            pricedCount: priced.length,
            withheldCount: unpriced.length,
            filteredOut: dropped,
            notFound,
            matches: shown,
          },
        };
      } catch (err) {
        return { content: [{ type: "text" as const, text: `Tennis lines unavailable: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    }
  );

  server.registerTool(
    "tkb_tennis_ml",
    {
      title: "One tennis match's ML, fresh (bet365 via MoviOdds)",
      description: `Re-pull one tennis match's match-winner price right before publishing, by player name or matchId. ADDED v2.21.0. Same labelling checks as tkb_tennis_matches. With includeMovement (default on) it adds each player's OPENING price and how many times the price moved, from the provider's price history.

Refuses when the player is on more than one match (pass matchId) or on none.`,
      inputSchema: OneInput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (input: z.infer<typeof OneInput>) => {
      try {
        if (!input.player && !input.matchId) {
          return { content: [{ type: "text" as const, text: "Pass a player or a matchId." }], isError: true };
        }
        const board = await loadBoard(movi, input.site);
        const hits = input.matchId
          ? board.matches.filter((m) => m.matchId === input.matchId)
          : board.matches.filter((m) => playerMatches(m, input.player!));
        if (!hits.length) {
          return { content: [{ type: "text" as const, text: `No tennis match on the bet365 board for ${input.matchId ? `id ${input.matchId}` : `"${input.player}"`}. It may not be posted yet, or the name differs (bet365 uses full names).` }] };
        }
        if (hits.length > 1) {
          return {
            content: [{ type: "text" as const, text: `"${input.player}" is on ${hits.length} matches. Pass matchId:\n${hits.map(line).join("\n")}` }],
            isError: true,
          };
        }
        const m = hits[0]!;
        let movement: Record<string, { open: string; latest: string; moves: number }> | null = null;
        const notes = [...m.notes];
        if (input.includeMovement && m.moneyline && m.marketGroup) {
          const h = await movi.history(m.matchId, m.marketGroup);
          if (h.ok) {
            const sum = summarizeHistory(h.data);
            movement = {};
            for (const s of [m.moneyline.home, m.moneyline.away]) {
              const e = sum.get(s.player);
              if (!e) continue;
              const toAm = (d: number) => {
                const a = d >= 2 ? Math.round((d - 1) * 100) : -Math.round(100 / (d - 1));
                return a > 0 ? `+${a}` : String(a);
              };
              movement[s.player] = { open: toAm(e.open), latest: toAm(e.latest), moves: e.moves };
            }
          } else notes.push(`Price history unavailable: ${h.reason}`);
        }
        const mv = movement && Object.keys(movement).length
          ? "\nMOVEMENT: " + Object.entries(movement).map(([p, v]) => `${p} opened ${v.open}, now ${v.latest} (${v.moves} moves)`).join("; ")
          : "";
        return {
          content: [{ type: "text" as const, text: `${line(m)}${mv}${notes.length ? `\nNOTES: ${notes.join(" ")}` : ""}${m.priceAgeMinutes !== null ? `\nPriced ${m.priceAgeMinutes} min ago.` : ""}\n${CAVEAT}` }],
          structuredContent: { source: "bet365 via MoviOdds", match: m, movement, notes },
        };
      } catch (err) {
        return { content: [{ type: "text" as const, text: `Tennis line unavailable: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
      }
    }
  );
}
