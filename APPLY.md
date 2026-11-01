# TKB Picks MCP v2.20.4: DraftKings CBB lines via ESPN

Upload these 5 files to GitHub main at the same paths (Add file > Upload files), commit, let Render redeploy. Nothing to delete, no env var changes.

## Files
- package.json (version 2.20.4)
- src/index.ts (registers the new tool, SERVER_VERSION 2.20.4)
- src/services/espnLines.ts (NEW: fetch, parse, label and check ESPN's DraftKings lines)
- src/tools/espnLines.ts (NEW: tkb_get_espn_lines)
- test/v2_20_4.test.ts (NEW)

## What it does
New tool tkb_get_espn_lines(sport="cbb" or "nba", date, teams optional). Returns DraftKings ML, spread and total for every game on a Pacific day from ESPN's scoreboard, which has the D1 games SportsGameOdds is missing.

## How the labels are kept accurate
- Each side is tied to a team by ESPN's home/away field and team id, never by list position.
- A market is returned only if it checks out: ML favourite matches the shorter price; spread sides mirror each other and agree with the ML favourite and ESPN's own summary ("GONZ -5.5"); over and under share one number.
- Anything that fails, or reads "OFF", is listed as WITHHELD with the reason. Nothing is guessed.
- Each side comes with a ready label ("Gonzaga -5.5 (-110)", "Purdue ML (+200)", "Total OVER 155.5 (-110)") and the house-rounded price.
- Neutral sites are flagged. "Purdue" never matches Purdue Fort Wayne; "Miami" never matches Miami (OH).

## Limits
DraftKings only. No timestamp from ESPN, so the run re-pulls right before writing. No half lines or team totals from this source.

## Scheduled runs
CBB PICKS was already updated to use this tool (it skips it cleanly if the deploy has not happened yet). No other run changes.

Tests: 1061/1061 pass. 12/12 mutations caught.
