import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { EspnClient } from "../services/espnClient.js";
import { slateDayBounds } from "../services/slateDay.js";
import { nameContains } from "./europaLines.js";
import { ESPN_EUROPA_HOST, parseEspnEuropaScoreboard, espnEuropaText, type EspnEuropaMatch } from "./espnEuropaLines.js";
import { pacificToday } from "./freeTools.js";

/**
 * SOCCER CUP LINES FROM ESPN (DRAFTKINGS): THE FA CUP. ADDED v2.27.0.
 *
 * The FA Cup is not on the Rookie SportsGameOdds plan. ESPN's scoreboard for
 * `soccer/eng.fa` answered HTTP 200 from Render on 2026-12-11 and names DraftKings as
 * its odds provider, the same setup tkb_europa_espn_lines reads. This tool reuses that
 * parser (./espnEuropaLines.ts is competition-agnostic) with every guard unchanged:
 * sides from ESPN's own homeAway, pre-match only, DraftKings only, three-way needs all
 * three sides and a sane overround, mirrored spread, single total number.
 *
 * NOT MEASURED when this was written: whether DraftKings prices are actually posted on
 * FA Cup matches. The one page copy that could be read was a stale first round match
 * with an empty odds field. The tool reports "No odds posted on ESPN" per match when
 * that is the case, so the first live round answers it.
 *
 * Free: no key, no quota, zero SGO entities. Not a sport code. One register line in
 * src/index.ts. ADDING ANOTHER ESPN SOCCER COMPETITION is one row in
 * ESPN_SOCCER_COMPETITIONS: the enum and messages are built from it.
 */

export const ESPN_SOCCER_COMPETITIONS = {
  facup: { path: "eng.fa", name: "FA Cup" },
} as const;
export type EspnCompetitionKey = keyof typeof ESPN_SOCCER_COMPETITIONS;
const KEYS = Object.keys(ESPN_SOCCER_COMPETITIONS) as [EspnCompetitionKey, ...EspnCompetitionKey[]];

/** `yyyymmdd` omitted asks ESPN for its current round, whatever dates that is. */
export function espnSoccerScoreboardUrl(path: string, yyyymmdd?: string): string {
  return `${ESPN_EUROPA_HOST}/apis/site/v2/sports/soccer/${path}/scoreboard?${yyyymmdd ? `dates=${yyyymmdd}&` : ""}limit=200`;
}

type Espn = Pick<EspnClient, "fetchRawEspn">;
const text = (t: string, structuredContent?: Record<string, unknown>, isError = false) => ({
  content: [{ type: "text" as const, text: t }],
  ...(structuredContent ? { structuredContent } : {}),
  ...(isError ? { isError: true } : {}),
});
const addDays = (ymd: string, d: number) => {
  const [y, m, dd] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, dd! + d)).toISOString().slice(0, 10);
};

const Input = z
  .object({
    competition: z.enum(KEYS).describe("Which competition: facup (the English FA Cup)."),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("YYYY-MM-DD, a PACIFIC calendar day. Default: today (Pacific). FA Cup rounds are spread over a long weekend, with replays and ties on other days."),
    team: z.string().optional().describe("Optional team name filter (partial, accents and case ignored)."),
  })
  .strict();

export function registerEspnCupTools(server: McpServer, espn: Espn, clock: () => number = Date.now) {
  server.registerTool(
    "tkb_soccer_espn_lines",
    {
      title: "FA Cup match lines, free (DraftKings via ESPN)",
      description: `Soccer cup matches for one day with DraftKings match lines read from ESPN's scoreboard: 3-way moneyline (home, draw, away), spread and total goals, with the opening price where ESPN carries one. ADDED v2.27.0. Competitions: facup (the English FA Cup).

FREE: no key, no quota, ZERO SportsGameOdds entities. The FA Cup is not on the SportsGameOdds plan, so this is the only FA Cup source in the connector. For Europa League use tkb_europa_espn_lines; for Ligue 1, Bundesliga, La Liga and Serie A use the tkb_soccer_* tools.

LABELLING GUARANTEES: home and away come from ESPN's own homeAway field, never from position; the 3-way price needs all three sides, a sane overround, a draw price that agrees with ESPN's separate drawOdds field, and agreement with ESPN's one-line summary when it names a team and price; a spread needs mirrored numbers and must not have the moneyline underdog laying goals; a total needs one number on both sides. A started or finished match is WITHHELD. A match with no DraftKings prices says so. Anything else is WITHHELD with the reason.

CUP RULE: the 3-way price settles on 90 minutes plus stoppage. A tie level after 90 minutes is a DRAW for this price even when one team later advances in extra time or on penalties. Grade a team pick with marketType moneyline_3way.

LIMITS: one book (DraftKings). No timestamp in ESPN's payload, so re-pull right before publishing. No player props, team totals or both teams to score. Lower-division ties may carry no prices.

When the day asked for has no matches, the tool also reads ESPN's current round (one more free request) and says which dates it covers.

Args: competition (facup), date (Pacific day, default today), team.`,
      inputSchema: Input,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (input: z.infer<typeof Input>) => {
      const comp = typeof input?.competition === "string" && input.competition in ESPN_SOCCER_COMPETITIONS ? ESPN_SOCCER_COMPETITIONS[input.competition as EspnCompetitionKey] : null;
      if (!comp) return text(`competition must be one of: ${KEYS.join(", ")}.`, undefined, true);
      try {
        const ymd = input.date ?? pacificToday(clock());
        const bounds = slateDayBounds(ymd);
        const lo = Date.parse(bounds.startsAfter);
        const hi = Date.parse(bounds.startsBefore);
        // ESPN's `dates=` is not a Pacific day: read the day and the next, keep kickoffs
        // inside the Pacific day, deduplicate by event id.
        const urls = [ymd, addDays(ymd, 1)].map((d) => espnSoccerScoreboardUrl(comp.path, d.replace(/-/g, "")));
        const seen = new Map<string, EspnEuropaMatch>();
        let unparsed = 0;
        const errors: string[] = [];
        for (const url of urls) {
          const res = await espn.fetchRawEspn(url);
          if (!res.ok) {
            errors.push(res.reason ?? "ESPN request failed");
            continue;
          }
          const parsed = parseEspnEuropaScoreboard(res.data);
          unparsed += parsed.unparsed;
          for (const m of parsed.matches) {
            const t = m.startsAt ? Date.parse(m.startsAt) : NaN;
            if (!Number.isNaN(t) && t >= lo && t <= hi) seen.set(m.espnEventId, m);
          }
        }
        if (errors.length === urls.length) return text(`ESPN ${comp.name} scoreboard unreachable. ${errors.join("; ")}`, undefined, true);

        const all = [...seen.values()].sort((a, b) => (a.startsAt ?? "").localeCompare(b.startsAt ?? ""));
        const matches = input.team ? all.filter((m) => nameContains(m.home, input.team!) || nameContains(m.away, input.team!)) : all;
        const priced = matches.filter((m) => m.priced).length;
        const head =
          `${comp.name}, Pacific day ${ymd} (${bounds.startsAfter} to ${bounds.startsBefore}): ${all.length} matches on ESPN` +
          (input.team ? `, ${matches.length} matching "${input.team}"` : "") +
          `, ${priced} with a publishable DraftKings line. SGO cost: 0 entities.` +
          (unparsed ? ` ${unparsed} events could not be parsed and are not shown.` : "") +
          (errors.length ? ` One of two ESPN requests failed (${errors[0]}), so the day may be incomplete.` : "") +
          `\nSource: DraftKings via ESPN (one book). Prices shown are house-rounded to the nearest 10; exact prices are in the structured output. No timestamp from ESPN: re-pull right before publishing. 3-way prices settle on 90 minutes.`;
        const base = { source: "DraftKings via ESPN", competition: comp.name, date: ymd };

        if (!all.length) {
          // One more free request: what does ESPN's current round cover?
          const cur = await espn.fetchRawEspn(espnSoccerScoreboardUrl(comp.path));
          let roundNote = "ESPN's current round could not be read.";
          let roundDays: string[] = [];
          if (cur.ok) {
            const p = parseEspnEuropaScoreboard(cur.data);
            roundDays = [...new Set(p.matches.map((m) => (m.startsAt ?? "").slice(0, 10)).filter(Boolean))].sort();
            const upcoming = p.matches.filter((m) => m.state === "pre").length;
            roundNote = p.matches.length
              ? `ESPN's current ${comp.name} round lists ${p.matches.length} matches (${upcoming} not yet started) on these UTC dates: ${roundDays.join(", ")}.`
              : `ESPN's current ${comp.name} round lists no matches.`;
          }
          return text(`${head}\nNo ${comp.name} match kicks off inside this Pacific day. ${roundNote}`, { ...base, matches: [], currentRoundDates: roundDays });
        }
        if (!matches.length) return text(`${head}\nNo match on this day involves "${input.team}". On ESPN: ${all.map((m) => m.matchup).join("; ")}.`, { ...base, matches: [] });
        return text(`${head}\n\n${matches.map(espnEuropaText).join("\n")}`, { ...base, window: bounds, matchesOnEspn: all.length, pricedCount: priced, unparsed, matches });
      } catch (err) {
        return text(`${comp.name} ESPN lines unavailable: ${err instanceof Error ? err.message : String(err)}`, undefined, true);
      }
    }
  );
}
