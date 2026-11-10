# TKB Picks MCP v2.21.0: tennis ML from bet365 (MoviOdds)

Built on GitHub main as it stands now (v2.20.5).

## Upload (GitHub, Add file > Upload files, same paths)
- package.json (version 2.21.0)
- src/index.ts (one import block and one register line for tennis; SERVER_VERSION 2.21.0)
- src/tennis/moviOddsClient.ts (NEW)
- src/tennis/tennisMoneyline.ts (NEW)
- src/tennis/tools.ts (NEW)
- test/v2_21_0.test.ts (NEW)

## Delete on GitHub
- src/tools/debugInjuries.ts (leftover from v2.15.0; nothing uses it, and an existing test checks it is gone)

## Render
- MOVIODDS_API_KEY: already added. Nothing else.

## What is new
Two tools, tennis only, all code in src/tennis/:
- tkb_tennis_matches: every tennis match bet365 has up, with both players' match-winner prices. Filters: date (Pacific day), tours (ATP, WTA, Challenger, ITF, UTR, Other), players, doubles (off by default), in-play (off by default), site (com by default).
- tkb_tennis_ml: one match, fresh, by player or matchId, plus the opening price and number of moves.

## Labelling checks (a match failing any is WITHHELD with the reason)
- Only the match-winner market: group 83 pre-match, 67 in play, and the group name must say "To Win".
- Exactly two live selections in one market, and their labels must be exactly the two players (accents and case ignored). Anything else is withheld.
- Not flagged stale by the provider, priced in the last 30 minutes, and the two prices form a normal margin (100% to 125%).
- Decimal prices converted to American, then house-rounded. Ready labels like "Jannik Sinner ML (-160)".

## What did not change
Everything else. tkb_get_odds sport="atp"/"wta" (SportsGameOdds) still works exactly as before. No other file was touched.

## Limits
bet365 only. Tour is read from bet365's league name, so it is a best guess. No uptime guarantee from the provider.

Tests: 1091/1091 pass. 17/17 mutations caught.
