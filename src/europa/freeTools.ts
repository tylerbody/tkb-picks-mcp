import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { EspnClient } from "../services/espnClient.js";
import { slateDayBounds, SLATE_TIME_ZONE } from "../services/slateDay.js";
import { nameContains } from "./europaLines.js";
import {
  europaScoreboardUrl,
  parseEspnEuropaScoreboard,
  espnEuropaText,
  catalogLeagues,
  isEuropaLeagueName,
  summarizeMoviOdds,
  type EspnEuropaMatch,
} from "./espnEuropaLines.js";

/**
 * EUROPA LEAGUE FREE SOURCES. ADDED v2.23.0. Zero SportsGameOdds entities.
 *
 *   tkb_europa_espn_lines     DraftKings 3-way moneyline, spread and total from ESPN's
 *                             scoreboard. No key, no quota.
 *   tkb_europa_bet365_check   DIAGNOSTIC. Asks MoviOdds (bet365) what it carries for
 *                             Europa League, by market group, with the installed key.
 *                             It is not a price source and must not back a pick.
 *
 * Same isolation as the rest of src/europa/: one register line in src/index.ts, no
 * sport code, no existing tool changed. The MoviOdds client is passed in from index.ts
 * as a structural type, so this folder imports nothing from src/tennis/.
 */

type Espn = Pick<EspnClient, "fetchRawEspn">;
type MoviResult = { ok: true; status: number; data: unknown } | { ok: false; status?: number; reason: string };
export interface MoviLike {
  hasKey: boolean;
  get(path: string, params: Record<string, string | number | undefined>): Promise<MoviResult>;
}

const text = (t: string, structuredContent?: Record<string, unknown>, isError = false) => ({
  content: [{ type: "text" as const, text: t }],
  ...(structuredContent ? { structuredContent } : {}),
  ...(isError ? { isError: true } : {}),
});

const addDays = (ymd: string, d: number) => {
  const [y, m, dd] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, dd! + d)).toISOString().slice(0, 10);
};

/** Today's calendar date in the slate time zone (Pacific). */
export function pacificToday(now: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: SLATE_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
}

const LinesInput = z
  .object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("YYYY-MM-DD, a PACIFIC calendar day. Default: today (Pacific). Europa League plays Thursdays, some Wednesdays."),
    team: z.string().optional().describe("Optional team name filter (partial, accents and case ignored)."),
  })
  .strict();

const CheckInput = z
  .object({
    league: z.string().optional().describe("Optional exact league name from MoviOdds' catalog to inspect. Default: every soccer league whose name contains \"Europa League\" (not Conference)."),
  })
  .strict();

export function registerEuropaFreeTools(server: McpServer, espn: Espn, movi: MoviLike, clock: () => number = Date.now) {
  server.registerTool(
    "tkb_europa_espn_lines",
    {
      title: "Europa League match lines, free (DraftKings via ESPN)",
      description: `UEFA Europa League matches for one day with DraftKings match lines read from ESPN's scoreboard: 3-way moneyline (home, draw, away), spread and total goals, with the opening price where ESPN carries one. ADDED v2.23.0.

USE THIS for Europa League game lines. FREE: no key, no quota, ZERO SportsGameOdds entities. The tkb_europa_matches and tkb_europa_odds tools read SGO, which refuses this league on the Rookie plan (measured 2026-12-09).

LABELLING GUARANTEES: home and away come from ESPN's own homeAway field, never from position; the 3-way price needs all three sides, a sane overround, a draw price that agrees with ESPN's separate drawOdds field, and agreement with ESPN's one-line summary when it names a team and price; a spread needs mirrored numbers and must not have the moneyline underdog laying goals; a total needs one number on both sides. A started or finished match is WITHHELD. Anything else is WITHHELD with the reason.

LIMITS: one book (DraftKings). No timestamp in ESPN's payload, so re-pull right before publishing. No player props, team totals or both teams to score. A team pick on the 3-way price LOSES on a draw; grade it with marketType moneyline_3way.

Args: date (Pacific day, default today), team.`,
      inputSchema: LinesInput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (input: z.infer<typeof LinesInput>) => {
      try {
        const ymd = input.date ?? pacificToday(clock());
        const bounds = slateDayBounds(ymd);
        // ESPN's `dates=` is not a Pacific day, so read the day and the next and keep
        // only kickoffs inside the Pacific day, deduplicated by event id.
        const urls = [ymd, addDays(ymd, 1)].map((d) => europaScoreboardUrl(d.replace(/-/g, "")));
        const seen = new Map<string, EspnEuropaMatch>();
        let unparsed = 0;
        const outsideStarts = new Map<string, string>();
        const errors: string[] = [];
        for (const url of urls) {
          const res = await espn.fetchRawEspn(url);
          if (!res.ok) {
            errors.push(`${url}: ${res.reason}`);
            continue;
          }
          const parsed = parseEspnEuropaScoreboard(res.data);
          unparsed += parsed.unparsed;
          for (const m of parsed.matches) {
            const t = m.startsAt ? Date.parse(m.startsAt) : NaN;
            if (Number.isNaN(t) || t < Date.parse(bounds.startsAfter) || t > Date.parse(bounds.startsBefore)) {
              outsideStarts.set(m.espnEventId, m.startsAt ?? "start ?");
              continue;
            }
            seen.set(m.espnEventId, m);
          }
        }
        const outside = outsideStarts.size;
        const outsideDays = [...new Set([...outsideStarts.values()].map((v) => v.slice(0, 10)))].sort().join(", ");
        if (errors.length === urls.length) return text(`ESPN Europa League scoreboard unreachable. ${errors.join("; ")}`, undefined, true);

        const all = [...seen.values()].sort((a, b) => (a.startsAt ?? "").localeCompare(b.startsAt ?? ""));
        const matches = input.team ? all.filter((m) => nameContains(m.home, input.team!) || nameContains(m.away, input.team!)) : all;
        const priced = matches.filter((m) => m.priced).length;
        const head =
          `Europa League, Pacific day ${ymd} (${bounds.startsAfter} to ${bounds.startsBefore}): ${all.length} matches on ESPN` +
          (input.team ? `, ${matches.length} matching "${input.team}"` : "") +
          `, ${priced} with a publishable DraftKings line. SGO cost: 0 entities.` +
          (unparsed ? ` ${unparsed} events could not be parsed and are not shown.` : "") +
          (errors.length ? ` One of two ESPN requests failed (${errors[0]}), so the day may be incomplete.` : "") +
          `\nSource: DraftKings via ESPN (one book). Prices shown are house-rounded to the nearest 10; exact prices are in the structured output. No timestamp from ESPN: re-pull right before publishing.`;

        if (!all.length) {
          return text(
            `${head}\nNo Europa League match kicks off inside this Pacific day (${outside} on ESPN's two dates fall outside it${outsideDays ? `, kicking off ${outsideDays} UTC` : ""}). Europa League plays Thursdays and some Wednesdays: try the next matchday's date.`,
            { source: "DraftKings via ESPN", date: ymd, matches: [], outsideWindow: outside }
          );
        }
        if (!matches.length) {
          return text(`${head}\nNo match on this day involves "${input.team}". On ESPN: ${all.map((m) => m.matchup).join("; ")}.`, { source: "DraftKings via ESPN", date: ymd, matches: [] });
        }
        return text(`${head}\n\n${matches.map(espnEuropaText).join("\n")}`, {
          source: "DraftKings via ESPN",
          date: ymd,
          window: bounds,
          matchesOnEspn: all.length,
          pricedCount: priced,
          unparsed,
          matches,
        });
      } catch (err) {
        return text(`Europa League ESPN lines unavailable: ${err instanceof Error ? err.message : String(err)}`, undefined, true);
      }
    }
  );

  server.registerTool(
    "tkb_europa_bet365_check",
    {
      title: "Europa League: what does bet365 (MoviOdds) carry? Diagnostic",
      description: `DIAGNOSTIC. Measures what MoviOdds (bet365) carries for UEFA Europa League with the key installed on this server: whether the league is in its soccer catalog, and which market groups come back on the odds board, flagging player prop groups (Player Shots, Player Shots On Target, goalscorer and similar). ADDED v2.23.0.

It exists to answer one question before anything is built: can Europa League player props come from the MoviOdds key already in use for tennis. It is NOT a price source and must never back a published pick.

COST: 2 MoviOdds requests (the free plan allows 5,000 a month). ZERO SportsGameOdds entities.

Args: league (optional exact catalog name; default every soccer league whose name contains "Europa League", Conference League excluded).`,
      inputSchema: CheckInput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (input: z.infer<typeof CheckInput>) => {
      try {
        const head = `BET365 (MoviOdds) EUROPA LEAGUE CHECK. Key installed: ${movi.hasKey ? "yes" : "NO"}. SGO cost: 0 entities.`;
        const cat = await movi.get("/catalog", { sport: "soccer" });
        if (!cat.ok) return text(`${head}\nCatalog request failed: ${cat.reason}`, { step: "catalog", ok: false, reason: cat.reason }, true);
        const c = catalogLeagues(cat.data);
        const names = Object.keys(c.leagues);
        if (!names.length) {
          return text(
            `${head}\nThe soccer catalog returned ${c.fixtures} fixtures but no league name could be read from them. First fixture keys: ${c.firstFixtureKeys.join(", ") || "none"}. Nothing is concluded.`,
            { step: "catalog", fixtures: c.fixtures, firstFixtureKeys: c.firstFixtureKeys }
          );
        }
        const wanted = input.league ? names.filter((n) => n.toLowerCase() === input.league!.trim().toLowerCase()) : names.filter(isEuropaLeagueName);
        const uefa = names.filter((n) => /uefa|europa|champions/i.test(n)).map((n) => `${n} (${c.leagues[n]})`);
        const catLine = `Soccer catalog: ${c.fixtures} fixtures across ${names.length} leagues. UEFA-looking leagues: ${uefa.join("; ") || "none"}.`;
        if (!wanted.length) {
          return text(
            `${head}\n${catLine}\nVERDICT: NO EUROPA LEAGUE in bet365's catalog right now${input.league ? ` under the name "${input.league}"` : ""}. Either MoviOdds does not carry it or no match is listed yet (bet365 lists fixtures a few days out). 1 MoviOdds request used.`,
            { step: "catalog", europaInCatalog: false, leagues: c.leagues }
          );
        }

        const odds = await movi.get("/odds", { sport: "soccer", league: wanted.join(",") });
        if (!odds.ok) {
          return text(
            `${head}\n${catLine}\nEuropa League IS in the catalog as: ${wanted.map((n) => `${n} (${c.leagues[n]} fixtures)`).join("; ")}.\nThe odds request failed: ${odds.reason}`,
            { step: "odds", europaInCatalog: true, catalogNames: wanted, ok: false, reason: odds.reason },
            true
          );
        }
        const s = summarizeMoviOdds(odds.data);
        const props = s.groups.filter((g) => g.playerProp);
        const groupLine = (g: (typeof s.groups)[number]) => `${g.groupName} [group ${g.groupId}]: ${g.quotes} quotes on ${g.matches} matches${g.sampleLabel ? `, e.g. "${g.sampleLabel}"` : ""}`;
        const verdict = !s.matches
          ? "VERDICT: the league is in the catalog but the odds board returned no matches for it."
          : !s.quotes
            ? "VERDICT: matches came back with NO quotes at all. The key's plan may not include this league's odds, or nothing is priced yet."
            : props.length
              ? `VERDICT: PLAYER PROPS PRESENT. ${props.length} player prop group(s) came back with this key.`
              : "VERDICT: NO PLAYER PROPS came back with this key. Only the market groups below. The free plan is described as main lines only, so props may need a paid MoviOdds plan, or bet365 has not posted them yet (props usually post 24 to 48 hours before kickoff).";
        const body = [
          head,
          catLine,
          `Europa League in the catalog as: ${wanted.map((n) => `${n} (${c.leagues[n]} fixtures)`).join("; ")}.`,
          `Odds board: ${s.matches} matches, ${s.matchesWithQuotes} with quotes, ${s.quotes} quotes in ${s.groups.length} market groups. 2 MoviOdds requests used.`,
          verdict,
          props.length ? `PLAYER PROP GROUPS:\n${props.map((g) => `  ${groupLine(g)}`).join("\n")}` : "",
          s.groups.length ? `ALL MARKET GROUPS (top 40 by size):\n${s.groups.filter((g) => !g.playerProp).slice(0, 40).map((g) => `  ${groupLine(g)}`).join("\n")}` : "",
          s.sampleMatches.length ? `SAMPLE MATCHES: ${s.sampleMatches.join("; ")}` : "",
          "DIAGNOSTIC ONLY. This tool must not back a published pick.",
        ].filter(Boolean);
        return text(body.join("\n"), { step: "odds", europaInCatalog: true, catalogNames: wanted, ...s, playerPropGroups: props });
      } catch (err) {
        return text(`bet365 Europa League check failed: ${err instanceof Error ? err.message : String(err)}`, undefined, true);
      }
    }
  );
}
