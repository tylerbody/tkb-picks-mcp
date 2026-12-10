import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SGOClient } from "../services/sgoClient.js";
import { nextCursorOfEvents } from "../services/sgoClient.js";
import { slateDayBounds } from "../services/slateDay.js";
import { DEFAULT_BOOKMAKERS } from "../constants.js";
import { flexIntOptional } from "../services/flexibleInput.js";
import type { SGOEvent } from "../types.js";
import {
  EUROPA_LEAGUE_ID,
  MATCH_LINE_ODD_IDS,
  parseEuropaMatch,
  booksSeen,
  nameContains,
  matchLinesText,
  propText,
  droppedText,
  type EuropaMatch,
} from "./europaLines.js";

/**
 * UEFA EUROPA LEAGUE TOOLS (SportsGameOdds). ADDED v2.22.0.
 *
 * Self-contained in src/europa/, registered by one line in src/index.ts. Europa League
 * is NOT a sport code: tkb_get_odds, the prop board, the screener, hit rates and the
 * graders do not know it and are untouched. These three tools are the whole feature.
 *
 * SGO COST, stated because the Rookie plan caps at 100,000 objects a month and bills
 * per event object returned (minimum 1 per response):
 *   tkb_europa_check     1 entity, 2 if the forward window is empty
 *   tkb_europa_matches   1 entity per match returned
 *   tkb_europa_odds      1 entity
 */

type Sgo = Pick<SGOClient, "getEvents">;

const DAY = 24 * 60 * 60 * 1000;
const iso = (ms: number) => new Date(ms).toISOString();
const text = (t: string, structuredContent?: Record<string, unknown>, isError = false) => ({
  content: [{ type: "text" as const, text: t }],
  ...(structuredContent ? { structuredContent } : {}),
  ...(isError ? { isError: true } : {}),
});
const errText = (what: string, err: unknown) => text(`${what}: ${err instanceof Error ? err.message : String(err)}`, undefined, true);

/** SGO answers an unentitled league with HTTP 200 and a notice string, not an error. */
function noticeOf(res: unknown): string | null {
  const r = (res ?? {}) as Record<string, unknown>;
  for (const k of ["notice", "message", "warning"]) if (typeof r[k] === "string" && (r[k] as string).trim()) return (r[k] as string).trim();
  return null;
}

const leagueOf = (e: SGOEvent): string | null => (typeof e.leagueID === "string" && e.leagueID ? e.leagueID : null);

const CAVEAT =
  "Source: SportsGameOdds, real book prices only (each market is one named book end to end). Prices shown are house-rounded to the nearest 10; exact prices are in the structured output. Re-pull right before publishing.";

const CheckInput = z.object({}).strict();

const MatchesInput = z
  .object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Optional YYYY-MM-DD, a PACIFIC calendar day. Omit (with no startsAfter) for the next 8 days."),
    startsAfter: z.string().optional().describe("ISO 8601 datetime lower bound. Used when date is omitted."),
    startsBefore: z.string().optional().describe("ISO 8601 datetime upper bound. Used when date is omitted."),
    team: z.string().optional().describe("Optional team name filter (partial, accents and case ignored)."),
    limit: flexIntOptional(1, 60).describe("Max matches fetched, default 40. Each match returned costs 1 SGO entity."),
  })
  .strict();

const OddsInput = z
  .object({
    eventID: z.string().min(1).describe("SGO eventID from tkb_europa_matches."),
    include: z.enum(["all", "lines", "props"]).optional().describe("all (default): match lines and player props. lines: match lines only. props: player props only. Same cost either way (1 entity)."),
    player: z.string().optional().describe("Optional player name filter for props (partial, accents and case ignored)."),
    market: z.string().optional().describe('Optional prop market filter by label, e.g. "Shots On Target", "Anytime Goalscorer" (partial, case ignored).'),
    maxRows: flexIntOptional(1, 300).describe("Max prop rows shown, default 80. Truncation is reported."),
  })
  .strict();

function linesSummary(m: EuropaMatch): string {
  const rows: [string, { priced: boolean } | null][] = [
    ["3-way ML", m.threeWay],
    ["2-way ML", m.twoWay],
    ["spread", m.spread],
    ["total", m.total],
    ["home team total", m.teamTotals.home],
    ["away team total", m.teamTotals.away],
    ["both teams to score", m.bothTeamsToScore],
  ];
  return rows.map(([n, mk]) => `${n} ${mk === null ? "absent" : mk.priced ? "PRICED" : "withheld"}`).join(", ");
}

export function registerEuropaTools(server: McpServer, sgo: Sgo, clock: () => number = Date.now) {
  server.registerTool(
    "tkb_europa_check",
    {
      title: "Europa League: can this SGO key see it? (1 to 2 entities)",
      description: `Measures whether the CURRENT SportsGameOdds key returns UEFA Europa League (leagueID ${EUROPA_LEAGUE_ID}) and what one match carries. ADDED v2.22.0.

It asks SGO for ONE upcoming Europa League match (next 21 days). If none comes back it asks for ONE from the last 45 days. It reports the match, how many odds and players are on it, which match lines and how many player props are priced at the default books, and which bookmakers appear at all.

COST: 1 SGO entity, or 2 when the forward window is empty. Do not poll it. Run it after the SGO key or plan changes, or when tkb_europa_matches comes back empty and you need to know why.

It never calls the league unentitled on its own: nothing in either window during the season (September to May) means the key is not returning the league, which on a plan change is the expected reading.`,
      inputSchema: CheckInput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () => {
      try {
        const now = clock();
        let requests = 1;
        let window = "next 21 days";
        let res = await sgo.getEvents({ leagueID: EUROPA_LEAGUE_ID, startsAfter: iso(now), startsBefore: iso(now + 21 * DAY), limit: 1 });
        let notice = noticeOf(res);
        let events = res?.data ?? [];
        const forwardEmpty = events.length === 0;
        if (forwardEmpty) {
          requests = 2;
          window = "last 45 days";
          res = await sgo.getEvents({ leagueID: EUROPA_LEAGUE_ID, startsAfter: iso(now - 45 * DAY), startsBefore: iso(now), limit: 1 });
          notice = noticeOf(res) ?? notice;
          events = res?.data ?? [];
        }
        const cost = `SGO cost: about ${requests} ${requests === 1 ? "entity" : "entities"} (${requests} request${requests === 1 ? "" : "s"}, 1 object minimum each).`;
        const head = `EUROPA LEAGUE ACCESS CHECK, leagueID ${EUROPA_LEAGUE_ID}. ${cost}`;
        const noteLine = notice ? `\nSGO NOTICE: ${notice}` : "";

        if (!events.length) {
          return text(
            `${head}\nVERDICT: NOTHING RETURNED. No match in the next 21 days and none in the last 45.${noteLine}\n` +
              `Europa League plays from September to May. Inside the season this means the current key is not returning the league (SGO answers a league a plan lacks with an empty list, not an error). Outside the season it is the calendar. ` +
              `tkb_get_api_usage shows which plan is installed.`,
            { leagueID: EUROPA_LEAGUE_ID, reachable: false, requests, notice }
          );
        }

        const ev = events[0]!;
        const lg = leagueOf(ev);
        if (lg && lg !== EUROPA_LEAGUE_ID) {
          return text(`${head}\nVERDICT: UNEXPECTED. SGO returned an event from league ${lg}, not ${EUROPA_LEAGUE_ID}. Nothing is concluded.${noteLine}`, { leagueID: EUROPA_LEAGUE_ID, reachable: false, returnedLeague: lg, requests, notice }, true);
        }
        const m = parseEuropaMatch(ev, { now, ignoreStatus: true, wantProps: true });
        const seen = booksSeen(ev);
        const players = new Set(m.props.map((p) => p.playerID)).size;
        const body =
          `VERDICT: REACHABLE. The current key returned a Europa League match (${window}${forwardEmpty ? "; nothing upcoming in the next 21 days" : ""}).${noteLine}\n` +
          `Sample: ${m.matchup}, starts ${m.startsAt ?? "?"}, state ${m.state}${m.statusLabel ? ` (${m.statusLabel})` : ""}, eventID ${m.eventID}.\n` +
          `On the event: ${m.oddsOnEvent} odds, ${m.playersOnEvent} players attached.\n` +
          (m.withheld.length
            ? `Could not read markets: ${m.withheld.join(" ")}\n`
            : `Match lines at the default books: ${linesSummary(m)}.\n` +
              `Player props at the default books: ${m.props.length} rows across ${players} players.\n`) +
          `Bookmakers on the event: ${seen.length ? seen.slice(0, 20).map((b) => `${b.book} ${b.odds}${b.blocked ? " (blocked)" : b.inDefault ? "" : " (not in default list)"}`).join(", ") : "none"}.\n` +
          (m.state !== "PRE_MATCH" ? `This sample is ${m.state}: its counts show coverage only, its prices are not publishable.\n` : "") +
          (droppedText(m) ? `${droppedText(m)}\n` : "") +
          `Next: tkb_europa_matches for the slate, tkb_europa_odds with an eventID for one match.`;
        return text(`${head}\n${body}`, {
          leagueID: EUROPA_LEAGUE_ID,
          reachable: true,
          window,
          requests,
          notice,
          sample: { eventID: m.eventID, matchup: m.matchup, startsAt: m.startsAt, state: m.state, oddsOnEvent: m.oddsOnEvent, playersOnEvent: m.playersOnEvent },
          propRows: m.props.length,
          propPlayers: players,
          bookmakers: seen,
          dropped: m.dropped,
          statIDsNotInCatalog: m.statIDsNotInCatalog,
        });
      } catch (err) {
        return errText("Europa League check failed", err);
      }
    }
  );

  server.registerTool(
    "tkb_europa_matches",
    {
      title: "Europa League slate with match lines (SGO)",
      description: `UEFA Europa League matches in a window, each with its match lines: 3-way moneyline (home, draw, away), 2-way moneyline when SGO carries one, spread and total goals, all REGULATION (90 minutes plus stoppage). ADDED v2.22.0. Europa League only; EPL and UCL stay on tkb_get_schedule and tkb_get_game_lines.

COST: 1 SGO entity per match returned (a full matchday is up to 18). Pull the slate ONCE per run, then use tkb_europa_odds by eventID.

LABELLING GUARANTEES: every side of a market comes from ONE named default book; home and away are read from the oddID's own entity and checked against its side, never from position; a total needs the same number on both sides and a spread mirrored numbers; the sides must form a sane overround; a started or finished match is WITHHELD. Anything else is WITHHELD with the reason.

WHAT IT CANNOT SEE: the request is narrowed to match-line markets at the default books, and SGO drops a match that carries none of them. So a match whose lines are not posted yet is ABSENT here, not listed as unpriced. If the slate looks short or empty, run tkb_europa_check (1 entity) to tell "not posted" from "key cannot see the league".

A team pick on the 3-way price LOSES on a draw. Grade it with marketType moneyline_3way.

Args: date (Pacific day) or startsAfter/startsBefore (default: next 8 days), team, limit (default 40).`,
      inputSchema: MatchesInput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (input: z.infer<typeof MatchesInput>) => {
      try {
        const now = clock();
        const limit = typeof input.limit === "number" ? input.limit : Number(input.limit) > 0 ? Number(input.limit) : 40;
        let startsAfter: string;
        let startsBefore: string;
        let windowNote: string;
        if (input.date) {
          const b = slateDayBounds(input.date);
          startsAfter = b.startsAfter;
          startsBefore = b.startsBefore;
          windowNote = `Pacific day ${input.date}`;
        } else {
          startsAfter = input.startsAfter ?? iso(now);
          startsBefore = input.startsBefore ?? iso(Date.parse(startsAfter) + 8 * DAY);
          windowNote = input.startsAfter || input.startsBefore ? "the window given" : "the next 8 days";
        }
        if (Number.isNaN(Date.parse(startsAfter)) || Number.isNaN(Date.parse(startsBefore))) {
          return text("startsAfter and startsBefore must be ISO 8601 datetimes.", undefined, true);
        }

        const events: SGOEvent[] = [];
        let cursor: string | undefined;
        let pages = 0;
        let truncated = false;
        let notice: string | null = null;
        do {
          const res = await sgo.getEvents({
            leagueID: EUROPA_LEAGUE_ID,
            startsAfter,
            startsBefore,
            oddIDs: MATCH_LINE_ODD_IDS.join(","),
            bookmakerID: DEFAULT_BOOKMAKERS,
            limit: Math.min(50, limit - events.length),
            cursor,
          });
          pages++;
          notice = noticeOf(res) ?? notice;
          events.push(...(res?.data ?? []));
          cursor = nextCursorOfEvents(res);
          if (cursor && (events.length >= limit || pages >= 3)) {
            truncated = true;
            break;
          }
        } while (cursor);

        const wrongLeague = events.filter((e) => leagueOf(e) !== null && leagueOf(e) !== EUROPA_LEAGUE_ID).length;
        let matches = events.filter((e) => leagueOf(e) === null || leagueOf(e) === EUROPA_LEAGUE_ID).map((e) => parseEuropaMatch(e, { now }));
        const fetched = matches.length;
        const returnedNames = matches.map((m) => m.matchup);
        if (input.team) matches = matches.filter((m) => nameContains(m.home, input.team!) || nameContains(m.away, input.team!));
        matches.sort((a, b) => (a.startsAt ?? "9").localeCompare(b.startsAt ?? "9"));
        const priced = matches.filter((m) => m.threeWay?.priced || m.twoWay?.priced || m.spread?.priced || m.total?.priced).length;

        const cost = `SGO cost: about ${Math.max(events.length, pages)} entities (1 per match returned).`;
        const head =
          `Europa League, ${windowNote} (${startsAfter} to ${startsBefore}): ${fetched} matches returned` +
          (input.team ? `, ${matches.length} matching "${input.team}"` : "") +
          `, ${priced} with a publishable match line. ${cost}` +
          (wrongLeague ? ` ${wrongLeague} events from another league were discarded.` : "") +
          (truncated ? ` TRUNCATED at ${events.length}: SGO has more matches in this window. Narrow the window.` : "") +
          (notice ? `\nSGO NOTICE: ${notice}` : "");

        if (!matches.length && fetched > 0) {
          return text(
            `${head}\nNo match in this window involves "${input.team}". Matches SGO returned: ${returnedNames.join("; ")}.`,
            { leagueID: EUROPA_LEAGUE_ID, startsAfter, startsBefore, fetched, matches: [], truncated, notice }
          );
        }
        if (!matches.length) {
          return text(
            `${head}\nNothing to show. Three different causes look identical here: no matches in this window, match lines not posted yet at the default books (SGO hides a match with none of the requested markets), or the current key not returning the league. tkb_europa_check (1 entity) tells them apart.`,
            { leagueID: EUROPA_LEAGUE_ID, startsAfter, startsBefore, fetched, matches: [], truncated, notice }
          );
        }

        const blocks = matches.map((m) => {
          const top = `${m.startsAt ?? "start ?"} | ${m.matchup} | id ${m.eventID}`;
          if (m.withheld.length) return `${top}\n  WITHHELD: ${m.withheld.join(" ")}`;
          return `${top}\n${matchLinesText(m, true, 2).map((l) => `  ${l}`).join("\n")}`;
        });
        return text(`${head}\n${CAVEAT}\n\n${blocks.join("\n")}`, {
          leagueID: EUROPA_LEAGUE_ID,
          startsAfter,
          startsBefore,
          fetched,
          pricedCount: priced,
          truncated,
          notice,
          matches: matches.map(({ props: _p, ...rest }) => rest),
        });
      } catch (err) {
        return errText("Europa League slate unavailable", err);
      }
    }
  );

  server.registerTool(
    "tkb_europa_odds",
    {
      title: "One Europa League match: lines and player props (SGO)",
      description: `Match lines and player props for ONE UEFA Europa League match, by eventID from tkb_europa_matches. ADDED v2.22.0.

MATCH LINES (regulation): 3-way moneyline, 2-way moneyline when present, spread, total goals, each team's total, both teams to score.
PLAYER PROPS (full match): over/under markets (Shots, Shots On Target, Goals, Assists, Passes Completed, Tackles, Saves and the rest of the soccer catalog EPL and UCL already use) and yes/no markets (Anytime Goalscorer, Any Assist, Any Goal Or Assist, Any Shot On Target, Any Yellow Card). Each row names the player, his team, the market, the book, the number and both prices.

COST: 1 SGO entity, whatever include is set to. Always by eventID.

LABELLING GUARANTEES: same as tkb_europa_matches, plus a player's name comes from the event's own player list (a market for a player with no name there is dropped and counted), and a market whose statID is not in the soccer catalog is counted under STATIDS NOT IN THE SOCCER CATALOG rather than shown under a guessed label. A prop posted on one side only (most Anytime Goalscorer prices) is shown and marked ONE-SIDED. Everything not shown is counted with its reason.

Props post roughly 24 to 48 hours before kickoff and are thinner for matches between smaller clubs. There are NO hit rates and NO grading tool for Europa League in this build: tkb_get_player_hit_rate and the graders do not know the league.

Args: eventID, include (all | lines | props), player, market, maxRows (default 80).`,
      inputSchema: OddsInput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (input: z.infer<typeof OddsInput>) => {
      try {
        const include = input.include ?? "all";
        const maxRows = typeof input.maxRows === "number" ? input.maxRows : Number(input.maxRows) > 0 ? Number(input.maxRows) : 80;
        const eventID = String(input.eventID ?? "").trim();
        if (!eventID) return text("Pass an eventID from tkb_europa_matches.", undefined, true);

        const res = await sgo.getEvents({ leagueID: EUROPA_LEAGUE_ID, eventIDs: eventID, bookmakerID: DEFAULT_BOOKMAKERS, limit: 1 });
        const notice = noticeOf(res);
        const ev = (res?.data ?? []).find((e) => e.eventID === eventID);
        const cost = "SGO cost: about 1 entity.";
        if (!ev) {
          return text(
            `No Europa League event came back for id ${eventID}. ${cost}${notice ? `\nSGO NOTICE: ${notice}` : ""}\n` +
              `Either the id is wrong, it belongs to another league (use that league's tools), or the event has no markets at the default books yet. Ids come from tkb_europa_matches.`,
            { leagueID: EUROPA_LEAGUE_ID, eventID, found: false, notice }
          );
        }
        const lg = leagueOf(ev);
        if (lg && lg !== EUROPA_LEAGUE_ID) {
          return text(`Event ${eventID} is a ${lg} event, not Europa League. Use that league's tools. ${cost}`, { eventID, found: false, returnedLeague: lg }, true);
        }

        const m = parseEuropaMatch(ev, { now: clock(), wantProps: include !== "lines" });
        const top = `${m.matchup} | starts ${m.startsAt ?? "?"} | id ${m.eventID} | ${m.oddsOnEvent} odds and ${m.playersOnEvent} players on the event. ${cost}`;
        if (m.withheld.length) {
          return text(`${top}\nWITHHELD: ${m.withheld.join(" ")}`, { leagueID: EUROPA_LEAGUE_ID, match: m });
        }

        const parts: string[] = [top, CAVEAT];
        if (include !== "props") parts.push("", "MATCH LINES", ...matchLinesText(m, false, 3));

        let rows = m.props;
        const filters: string[] = [];
        if (include !== "lines") {
          if (input.player) {
            rows = rows.filter((r) => nameContains(r.player, input.player!));
            filters.push(`player "${input.player}"`);
          }
          if (input.market) {
            rows = rows.filter((r) => nameContains(r.market, input.market!));
            filters.push(`market "${input.market}"`);
          }
          const shown = rows.slice(0, maxRows);
          const playersShown = new Set(rows.map((r) => r.playerID)).size;
          parts.push(
            "",
            `PLAYER PROPS: ${m.props.length} priced rows on the event` +
              (filters.length ? `, ${rows.length} after ${filters.join(" and ")}` : "") +
              `, ${playersShown} players.` +
              (shown.length < rows.length ? ` ROWS CLIPPED: showing ${shown.length} of ${rows.length}. Raise maxRows or filter by player or market.` : "")
          );
          if (!m.props.length) {
            parts.push(
              m.playersOnEvent === 0
                ? "No players are attached to this match yet: books have not posted player props. They usually post 24 to 48 hours before kickoff."
                : "Players are attached but no prop has a complete price at a default book. See NOT SHOWN below."
            );
          } else if (!rows.length) {
            parts.push("No prop row matches that filter. Drop the filter to see every player and market on the match.");
          } else parts.push(...shown.map((r) => propText(r)));
          rows = shown;
        }
        const d = droppedText(m);
        if (d) parts.push("", d);
        return text(parts.join("\n"), {
          leagueID: EUROPA_LEAGUE_ID,
          notice,
          match: { ...m, props: include === "lines" ? [] : rows },
          propRowsOnEvent: m.props.length,
        });
      } catch (err) {
        return errText("Europa League odds unavailable", err);
      }
    }
  );
}
