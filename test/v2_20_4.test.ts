import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  parseEspnEventLines,
  parseAmerican,
  parseLine,
  teamMatches,
  getEspnLinesForDate,
  espnScoreboardUrl,
} from "../src/services/espnLines.js";
import { registerEspnLinesTool } from "../src/tools/espnLines.js";

/**
 * v2.20.4: DraftKings lines via ESPN. The fixture odds object is the VERBATIM shape read
 * live 2026-11-01 for Grambling at Northern Illinois (401920912), links stripped.
 */

const dkOdds = (o: {
  details: string; ou: number; homeFav: boolean; homeId: string; awayId: string;
  mlH: string; mlA: string; spH: string; spA: string; spOH?: string; spOA?: string; tO: string; tU: string;
}) => ({
  provider: { id: "100", name: "DraftKings", priority: 1, displayName: "DraftKings" },
  details: o.details,
  overUnder: o.ou,
  spread: Number(o.spH),
  awayTeamOdds: { favorite: !o.homeFav, underdog: o.homeFav, team: { id: o.awayId }, favoriteAtOpen: !o.homeFav },
  homeTeamOdds: { favorite: o.homeFav, underdog: !o.homeFav, team: { id: o.homeId }, favoriteAtOpen: o.homeFav },
  moneyline: {
    displayName: "Moneyline",
    home: { close: { odds: o.mlH }, open: { odds: o.mlH } },
    away: { close: { odds: o.mlA }, open: { odds: o.mlA } },
  },
  pointSpread: {
    home: { close: { line: o.spH, odds: o.spOH ?? "-110" }, open: { line: o.spH, odds: "-110" } },
    away: { close: { line: o.spA, odds: o.spOA ?? "-110" }, open: { line: o.spA, odds: "-110" } },
  },
  total: {
    over: { close: { line: o.tO, odds: "-110" }, open: { line: o.tO, odds: "-110" } },
    under: { close: { line: o.tU, odds: "-110" }, open: { line: o.tU, odds: "-110" } },
  },
});

const event = (id: string, date: string, neutral: boolean, home: [string, string, string, string], away: [string, string, string, string], odds: unknown[]) => ({
  id,
  date,
  competitions: [
    {
      date,
      neutralSite: neutral,
      status: { type: { state: "pre" } },
      competitors: [
        { homeAway: "home", team: { id: home[0], location: home[1], name: home[2].slice(home[1].length).trim(), displayName: home[2], abbreviation: home[3] } },
        { homeAway: "away", team: { id: away[0], location: away[1], name: away[2].slice(away[1].length).trim(), displayName: away[2], abbreviation: away[3] } },
      ],
      odds,
    },
  ],
});

const NIU: [string, string, string, string] = ["2459", "Northern Illinois", "Northern Illinois Huskies", "NIU"];
const GRAM: [string, string, string, string] = ["2755", "Grambling", "Grambling Tigers", "GRAM"];
const gramNiu = () =>
  event("401920912", "2026-11-02T20:00Z", true, NIU, GRAM, [
    dkOdds({ details: "NIU -5.5", ou: 147.5, homeFav: true, homeId: "2459", awayId: "2755", mlH: "-238", mlA: "+195", spH: "-5.5", spA: "+5.5", tO: "o147.5", tU: "u147.5" }),
  ]);

const PUR: [string, string, string, string] = ["2509", "Purdue", "Purdue Boilermakers", "PUR"];
const GONZ: [string, string, string, string] = ["2250", "Gonzaga", "Gonzaga Bulldogs", "GONZ"];
const gonzPur = () =>
  event("401921704", "2026-11-03T00:30Z", true, PUR, GONZ, [
    dkOdds({ details: "GONZ -5.5", ou: 155.5, homeFav: false, homeId: "2509", awayId: "2250", mlH: "+200", mlA: "-245", spH: "+5.5", spA: "-5.5", tO: "o155.5", tU: "u155.5" }),
  ]);

describe("parsers", () => {
  test("prices and lines", () => {
    assert.equal(parseAmerican("-238"), -238);
    assert.equal(parseAmerican("+195"), 195);
    assert.equal(parseAmerican("EVEN"), 100);
    assert.equal(parseAmerican("OFF"), null);
    assert.equal(parseAmerican(""), null);
    assert.equal(parseLine("o147.5"), 147.5);
    assert.equal(parseLine("u147.5"), 147.5);
    assert.equal(parseLine("+5.5"), 5.5);
    assert.equal(parseLine("-5.5"), -5.5);
    assert.equal(parseLine("PK"), 0);
  });
});

describe("labelling: every side tied to the right team", () => {
  test("verbatim Grambling at Northern Illinois", () => {
    const g = parseEspnEventLines(gramNiu())!;
    assert.equal(g.matchup, "Grambling @ Northern Illinois");
    assert.equal(g.provider, "DraftKings");
    assert.equal(g.moneyline!.home.team, "Northern Illinois");
    assert.equal(g.moneyline!.home.americanOdds, "-238");
    assert.equal(g.moneyline!.home.roundedOdds, "-240");
    assert.equal(g.moneyline!.away.pickLabel, "Grambling ML (+200)");
    assert.equal(g.moneyline!.favorite, "Northern Illinois");
    assert.equal(g.spread!.home.pickLabel, "Northern Illinois -5.5 (-110)");
    assert.equal(g.spread!.away.pickLabel, "Grambling +5.5 (-110)");
    assert.equal(g.spread!.favorite, "Northern Illinois");
    assert.equal(g.total!.over.pickLabel, "Total OVER 147.5 (-110)");
    assert.ok(g.neutralSite);
    assert.match(g.notes.join(" "), /designated home team/);
    assert.deepEqual(g.withheld, []);
  });

  test("neutral site with the AWAY team favoured (Gonzaga vs Purdue)", () => {
    const g = parseEspnEventLines(gonzPur())!;
    assert.equal(g.moneyline!.favorite, "Gonzaga");
    assert.equal(g.moneyline!.away.pickLabel, "Gonzaga ML (-250)");
    assert.equal(g.moneyline!.home.pickLabel, "Purdue ML (+200)");
    assert.equal(g.spread!.away.pickLabel, "Gonzaga -5.5 (-110)");
    assert.equal(g.spread!.home.pickLabel, "Purdue +5.5 (-110)");
  });

  test("competitor order in the array does not matter", () => {
    const e = gramNiu() as any;
    e.competitions[0].competitors.reverse();
    const g = parseEspnEventLines(e)!;
    assert.equal(g.moneyline!.home.team, "Northern Illinois");
    assert.equal(g.spread!.away.line, "+5.5");
  });
});

describe("withholding instead of guessing", () => {
  test("ML 'OFF' is withheld, spread and total still publish (measured: EIU at IU)", () => {
    const e = gramNiu() as any;
    e.competitions[0].odds[0].moneyline.home.close.odds = "OFF";
    e.competitions[0].odds[0].moneyline.away.close.odds = "OFF";
    const g = parseEspnEventLines(e)!;
    assert.equal(g.moneyline, null);
    assert.ok(g.spread && g.total);
    assert.match(g.withheld.join(" "), /ML not posted/);
    assert.ok(g.priced);
  });

  test("favourite flag disagreeing with the prices withholds the ML", () => {
    const e = gramNiu() as any;
    e.competitions[0].odds[0].moneyline.home.close.odds = "+195";
    e.competitions[0].odds[0].moneyline.away.close.odds = "-238";
    const g = parseEspnEventLines(e)!;
    assert.equal(g.moneyline, null);
    assert.match(g.withheld.join(" "), /favourite/);
  });

  test("non-mirrored spread is withheld", () => {
    const e = gramNiu() as any;
    e.competitions[0].odds[0].pointSpread.away.close.line = "+6.5";
    const g = parseEspnEventLines(e)!;
    assert.equal(g.spread, null);
    assert.match(g.withheld.join(" "), /mirror/);
  });

  test("details naming the other team withholds the spread", () => {
    const e = gramNiu() as any;
    e.competitions[0].odds[0].details = "GRAM -5.5";
    const g = parseEspnEventLines(e)!;
    assert.equal(g.spread, null);
    assert.match(g.withheld.join(" "), /names GRAM/);
  });

  test("ML and spread favouring different teams withholds the spread", () => {
    const e = gramNiu() as any;
    const o = e.competitions[0].odds[0];
    o.homeTeamOdds.favorite = false; o.awayTeamOdds.favorite = false; // no flag to lean on
    o.pointSpread.home.close.line = "+5.5"; o.pointSpread.away.close.line = "-5.5"; o.details = "GRAM -5.5";
    const g = parseEspnEventLines(e)!;
    assert.ok(g.moneyline);
    assert.equal(g.spread, null);
    assert.match(g.withheld.join(" "), /ML favours/);
  });

  test("over and under on different numbers withholds the total", () => {
    const e = gramNiu() as any;
    e.competitions[0].odds[0].total.under.close.line = "u148.5";
    const g = parseEspnEventLines(e)!;
    assert.equal(g.total, null);
  });

  test("odds team id not matching the competitor withholds everything", () => {
    const e = gramNiu() as any;
    e.competitions[0].odds[0].homeTeamOdds.team.id = "9999";
    const g = parseEspnEventLines(e)!;
    assert.equal(g.priced, false);
    assert.match(g.withheld.join(" "), /team id/);
  });

  test("a non-DraftKings provider is never published as DraftKings", () => {
    const e = gramNiu() as any;
    e.competitions[0].odds[0].provider = { name: "ESPN BET" };
    const g = parseEspnEventLines(e)!;
    assert.equal(g.priced, false);
    assert.match(g.withheld.join(" "), /No DraftKings line; providers present: ESPN BET/);
  });

  test("absurd overround withholds the ML", () => {
    const e = gramNiu() as any;
    e.competitions[0].odds[0].moneyline.home.close.odds = "-900";
    e.competitions[0].odds[0].moneyline.away.close.odds = "-200";
    const g = parseEspnEventLines(e)!;
    assert.equal(g.moneyline, null);
  });
});

describe("team matching never crosses schools", () => {
  const pfw = { espnId: "2870", school: "Purdue Fort Wayne", fullName: "Purdue Fort Wayne Mastodons", abbreviation: "PFW" };
  const pur = { espnId: "2509", school: "Purdue", fullName: "Purdue Boilermakers", abbreviation: "PUR" };
  const moh = { espnId: "193", school: "Miami (OH)", fullName: "Miami (OH) RedHawks", abbreviation: "M-OH" };
  const stj = { espnId: "2599", school: "St. John's", fullName: "St. John's Red Storm", abbreviation: "SJU" };
  test("exact", () => {
    assert.ok(teamMatches(pur, "Purdue"));
    assert.ok(!teamMatches(pfw, "Purdue"));
    assert.ok(!teamMatches(moh, "Miami"));
    assert.ok(teamMatches(moh, "Miami (OH)"));
    assert.ok(teamMatches(stj, "St. John's"));
    assert.ok(teamMatches(stj, "Saint John's"));
    assert.ok(teamMatches(pur, "PUR"));
    assert.ok(teamMatches(pur, "Purdue Boilermakers"));
  });
});

describe("Pacific day window and dedupe", () => {
  test("fetches the date and the next ESPN date, keeps only the Pacific day, dedupes", async () => {
    const urls: string[] = [];
    const late = gonzPur() as any; // 2026-11-03T00:30Z = Nov 2 5:30 PM PT
    const nextDayGame = event("1", "2026-11-03T09:00Z", false, NIU, GRAM, []); // Nov 3 1 AM PT: outside
    const fake = {
      fetchRawEspn: async (url: string) => {
        urls.push(url);
        return { ok: true as const, status: 200, elapsedMs: 1, url, data: { events: [gramNiu(), late, nextDayGame] } };
      },
    };
    const r = await getEspnLinesForDate(fake as never, "cbb", "2026-11-02");
    assert.deepEqual(urls, [espnScoreboardUrl("cbb", "20261102"), espnScoreboardUrl("cbb", "20261103")]);
    assert.match(urls[0]!, /groups=50/);
    assert.deepEqual(r.games.map((g) => g.espnEventId), ["401920912", "401921704"]);
  });

  test("both fetches failing is an error, not an empty slate", async () => {
    const fake = { fetchRawEspn: async (url: string) => ({ ok: false as const, elapsedMs: 1, url, reason: "HTTP 403" }) };
    await assert.rejects(getEspnLinesForDate(fake as never, "cbb", "2026-11-02"), /unreachable/);
  });
});

describe("v2.20.5: NBA labels use the nickname, never the city", () => {
  const nbaEvent = () => {
    const e = event("401909906", "2026-11-02T02:00Z", false,
      ["13", "Los Angeles", "Los Angeles Lakers", "LAL"], ["28", "Toronto", "Toronto Raptors", "TOR"],
      [dkOdds({ details: "LAL -4.5", ou: 227.5, homeFav: true, homeId: "13", awayId: "28", mlH: "-180", mlA: "+150", spH: "-4.5", spA: "+4.5", tO: "o227.5", tU: "u227.5" })]) as any;
    e.competitions[0].competitors[0].team.name = "Lakers";
    e.competitions[0].competitors[1].team.name = "Raptors";
    return e;
  };
  test("labels", () => {
    const g = parseEspnEventLines(nbaEvent(), "nickname")!;
    assert.equal(g.matchup, "Raptors @ Lakers");
    assert.equal(g.moneyline!.home.pickLabel, "Lakers ML (-180)");
    assert.equal(g.spread!.away.pickLabel, "Raptors +4.5 (-110)");
    assert.ok(teamMatches(g.home, "Lakers"));
    assert.ok(teamMatches(g.home, "Los Angeles Lakers"));
    assert.ok(!teamMatches(g.home, "Clippers"));
  });
  test("the nba fetch path labels by nickname", async () => {
    const fake = { fetchRawEspn: async (url: string) => ({ ok: true as const, status: 200, elapsedMs: 1, url, data: { events: [nbaEvent()] } }) };
    const r = await getEspnLinesForDate(fake as never, "nba", "2026-11-01");
    assert.equal(r.games[0]!.moneyline!.home.team, "Lakers");
  });
  test("a CBB mascot alone never matches (many schools are Tigers)", () => {
    const g = parseEspnEventLines(gramNiu())!;
    assert.ok(!teamMatches(g.away, "Tigers"));
  });
});

describe("tool", () => {
  const capture = () => {
    const handlers: Record<string, (p: never) => Promise<any>> = {};
    return { server: { registerTool: (n: string, _d: unknown, h: never) => { handlers[n] = h as never; } } as never, handlers };
  };
  test("teams filter reports schools ESPN does not have", async () => {
    const fake = { fetchRawEspn: async (url: string) => ({ ok: true as const, status: 200, elapsedMs: 1, url, data: { events: [gramNiu(), gonzPur()] } }) };
    const { server, handlers } = capture();
    registerEspnLinesTool(server, fake as never);
    const r = await handlers["tkb_get_espn_lines"]!({ sport: "cbb", date: "2026-11-02", teams: ["Purdue", "Duke"], includeUnpriced: false, compact: true } as never);
    assert.equal(r.structuredContent.pricedCount, 1);
    assert.deepEqual(r.structuredContent.notFound, ["Duke"]);
    assert.match(r.content[0].text, /Gonzaga @ Purdue \[NEUTRAL\]/);
    assert.match(r.content[0].text, /SPREAD Gonzaga -5.5 \(-110\) \/ Purdue \+5.5 \(-110\)/);
    assert.match(r.content[0].text, /DraftKings via ESPN/);
  });
});
