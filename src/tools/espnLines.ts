import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { EspnClient } from "../services/espnClient.js";
import {
  getEspnLinesForDate,
  teamMatches,
  type EspnGameLines,
  type EspnLinesSport,
} from "../services/espnLines.js";

/**
 * tkb_get_espn_lines. ADDED v2.20.4. See services/espnLines.ts for the measured shape,
 * the labelling checks and why this exists (SGO's NCAAB feed misses most D1 games).
 */

const InputSchema = z
  .object({
    sport: z
      .enum(["cbb", "nba"])
      .describe("cbb (men's college basketball, all D1) or nba."),
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .describe("YYYY-MM-DD, read as a PACIFIC calendar day (same as tkb_get_schedule)."),
    teams: z
      .array(z.string())
      .optional()
      .describe(
        "Optional school names to keep, e.g. ['Purdue','Gonzaga']. Exact school, full name or ESPN abbreviation; 'Purdue' never matches Purdue Fort Wayne and 'Miami' never matches Miami (OH)."
      ),
    includeUnpriced: z
      .boolean()
      .default(false)
      .describe("Also list games ESPN has with no DraftKings line (names only). Off by default to keep the answer short."),
    compact: z
      .boolean()
      .default(true)
      .describe("One short line per game (default). Set false for full objects with open lines and withheld reasons."),
  })
  .strict();

type Input = z.infer<typeof InputSchema>;

function compactLine(g: EspnGameLines): string {
  const parts: string[] = [];
  if (g.moneyline) parts.push(`ML ${g.moneyline.away.team} ${g.moneyline.away.roundedOdds} / ${g.moneyline.home.team} ${g.moneyline.home.roundedOdds}`);
  if (g.spread) parts.push(`SPREAD ${g.spread.away.team} ${g.spread.away.line} (${g.spread.away.roundedOdds}) / ${g.spread.home.team} ${g.spread.home.line} (${g.spread.home.roundedOdds})`);
  if (g.total) parts.push(`TOTAL ${g.total.over.line} O ${g.total.over.roundedOdds} / U ${g.total.under.roundedOdds}`);
  const flags = [g.neutralSite ? "NEUTRAL" : "", g.status !== "pre" ? g.status.toUpperCase() : ""].filter(Boolean).join(",");
  const withheld = g.withheld.length ? ` | WITHHELD: ${g.withheld.join(" ")}` : "";
  return `${g.startTimeISO ?? "?"} | ${g.matchup}${flags ? ` [${flags}]` : ""} | ${parts.join(" | ") || "no publishable market"}${withheld} | espnEventId ${g.espnEventId}`;
}

export function registerEspnLinesTool(server: McpServer, espn: EspnClient | null) {
  server.registerTool(
    "tkb_get_espn_lines",
    {
      title: "DraftKings game lines via ESPN (fills SGO gaps)",
      description: `DraftKings moneyline, spread and total for every game on a date, read from ESPN's public scoreboard. ADDED v2.20.4.

WHY: SportsGameOdds' college basketball feed is missing most real D1 games (measured: no Gonzaga vs Purdue, Arizona vs UCLA or Army at Duke on Nov 2, 2026; Duke had zero SGO games Nov 1 to 12). ESPN lists those games with DraftKings lines. Use this for any game tkb_get_game_lines does not have. Costs zero SGO entities.

LABELLING GUARANTEES: every side is tied to a team by ESPN's home/away field and team id, never by position. A market is returned only if it is internally consistent (ML favourite matches the shorter price and the overround is sane; spread sides mirror each other and the favourite agrees with the ML and ESPN's summary; over and under share one line). Anything inconsistent or "OFF" is listed under WITHHELD with the reason, never guessed.

Each priced side carries: team, line, americanOdds, roundedOdds (the house rounding, publish this), the opener, and a ready pickLabel such as "Purdue +5.5 (-110)" or "Total OVER 155.5 (-110)".

CAVEATS: DraftKings only (one book). ESPN gives no timestamp, so re-pull right before publishing. "close" in ESPN's payload is the latest number. At a NEUTRAL site the "home" team is only ESPN's designation. No player props and no half lines here.

Args:
  - sport: cbb or nba
  - date: YYYY-MM-DD (Pacific day)
  - teams (optional): school names to keep
  - includeUnpriced (default false), compact (default true)`,
      inputSchema: InputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (input: Input) => {
      if (!espn) {
        return { content: [{ type: "text" as const, text: "ESPN client is not configured on this server." }], isError: true };
      }
      try {
        const res = await getEspnLinesForDate(espn, input.sport as EspnLinesSport, input.date);
        let games = res.games;
        const unmatched: string[] = [];
        if (input.teams?.length) {
          const keep = new Set<EspnGameLines>();
          for (const t of input.teams) {
            const hits = games.filter((g) => teamMatches(g.home, t) || teamMatches(g.away, t));
            if (!hits.length) unmatched.push(t);
            hits.forEach((h) => keep.add(h));
          }
          games = games.filter((g) => keep.has(g));
        }
        const priced = games.filter((g) => g.priced);
        const unpriced = games.filter((g) => !g.priced);
        const header =
          `ESPN ${input.sport.toUpperCase()} ${input.date} (Pacific day ${res.window.startsAfter} to ${res.window.startsBefore}): ` +
          `${games.length} games, ${priced.length} with a publishable DraftKings line, ${unpriced.length} without.` +
          (unmatched.length ? ` NOT FOUND on ESPN for this date: ${unmatched.join(", ")}.` : "") +
          (res.unparsed ? ` ${res.unparsed} ESPN event(s) could not be parsed and were skipped.` : "") +
          `\nSource: DraftKings via ESPN. One book, no timestamp: re-pull before publishing.`;
        const body = input.compact
          ? priced.map(compactLine).join("\n") +
            (input.includeUnpriced && unpriced.length
              ? `\n\nNO PUBLISHABLE LINE:\n` + unpriced.map((g) => `${g.matchup}${g.withheld.length ? ` (${g.withheld.join(" ")})` : ""}`).join("\n")
              : "")
          : JSON.stringify({ priced, unpriced: input.includeUnpriced ? unpriced : undefined }, null, 1);
        return {
          content: [{ type: "text" as const, text: `${header}\n\n${body}` }],
          structuredContent: {
            sport: input.sport,
            date: input.date,
            window: res.window,
            source: "DraftKings via ESPN",
            gameCount: games.length,
            pricedCount: priced.length,
            notFound: unmatched,
            games: input.includeUnpriced ? games : priced,
          },
        };
      } catch (err) {
        return {
          content: [{ type: "text" as const, text: `ESPN lines unavailable: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        };
      }
    }
  );
}
