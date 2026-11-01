# TKB Picks MCP v2.20.5: NBA label fix for tkb_get_espn_lines

Upload these 4 files to GitHub main at the same paths, commit, let Render redeploy. Nothing to delete.

- package.json, src/index.ts (version 2.20.5)
- src/services/espnLines.ts
- test/v2_20_4.test.ts

Fix: NBA lines from ESPN were labelled by city ("Los Angeles ML"), which is ambiguous (Lakers or Clippers). NBA now uses the nickname ("Lakers ML (-180)") and the teams filter accepts "Lakers" or "Los Angeles Lakers". CBB is unchanged (school names), and a mascot alone ("Tigers") never matches a CBB team.

Tests 1064/1064, mutations 3/3 caught.
