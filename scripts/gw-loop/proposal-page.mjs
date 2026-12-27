#!/usr/bin/env node
// =============================================================================
// proposal-page — the ONE visual a research run produces.
//
// Deterministic (no LLM): reads the proposal JSON the research agent wrote, the
// live FPL API and the agent's sourced notes, and renders a self-contained,
// phone-first HTML page, the same view every gameweek. The doc (gw<N>.md) is
// what the next run reads; this page is what the human decides on.
//
// Sections, in this order, always, in the house brand (brand.mjs):
//   header + the "calculated, not predicted" warning
//   the call (chip, transfers, captain, XI vs keeping the squad on the BLENDED
//     number, the armband on the blended number against the field's captain,
//     and "the crowd says" when most stance sources are against a pick)
//   calc against the consensus (calc, consensus, blended per player, the top 50
//     and the stance counts, from the community doc)
//   the pitch (proposed XI by position, bench below; tap a shirt for its card)
//   transfers (out -> in, side by side) and who is kept
//   prices: bought / now / sell for the fifteen we own, this round's price move
//     and net transfers for them and for the incoming players, rising or falling
//   one card per proposed player: points, last five matches with scores, next
//     six fixtures, this week's matchup + head-to-head, why (sourced), news,
//     calculated points, feedback buttons
//   the sold players, same cards
//   your feedback (collected from the buttons, copy it into the session)
//   how the calculation works + a table view
//
// Add a section here when we add one to the process; do not improvise per week.
//
//   proposal-page.mjs --gw 6 [--proposal file] [--notes file] [--session url]
//                     [--community file] [--w 0.3] [--put] [--doc-id gw6]
//                     [--out /tmp/x.html] [--publish]
//
// --proposal defaults to $FPL_LOOP_STATE/proposals/gw<N>.json. Notes come from
// the proposal's "notes" key, or --notes <file> (same shape, see below).
// --publish hands the file to `artifact publish` under the slug
// fpl-gw<N>-proposal and prints the URL, which is stable across re-publishes.
//
// The blend (community.mjs makes the doc): every player gets
//   blended = (1 - w) x calc + w x consensus   (calc alone with no consensus)
// for this gameweek, and blended_six = calc_six + (blended - calc), so only this
// gameweek's part of the six moves. BLENDED is the number the page ranks and picks
// on. The community doc defaults to $FPL_LOOP_STATE/community/gw<N>.json
// (--community overrides); w comes from community/weight.json, else the huddle
// weight doc, else 0 (the page says which; --w overrides for a what-if). The page
// writes each player's decision block back into that file, and --put (or
// --publish) puts it on huddle as doc gw<N> (--doc-id overrides; a test doc
// goes to test-gw<N>). A failed put is a warning: the page still publishes.
//
// Notes shape (all optional; written by the research agent, every claim sourced):
//   { "h2h":     { "MUN-TOT": { "text": "...", "url": "..." } },          // home-away short names
//     "players": { "426": { "why":   [{ "text": "...", "source": "...", "url": "..." }],
//                           "news":  { "text": "...", "url": "..." },
//                           "avail": { "6": 0.25 } } } }                    // P(start) override per GW
// The proposal's optional "chip_plan" ({"bboost": "GW19", "freehit": "GW17 or GW18", "note": "..."})
// labels the chips still to play, which the page reads from my-team, in the call's Chip row.
// =============================================================================
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { brandHead, brandSprite, BRAND_VERSION } from "./brand.mjs";
import { readJson, writeJson, putDoc, gwPath, readWeight, blend, r2, stanceCounts, PROJECT, COLLECTION } from "./community-lib.mjs";

const STATE_DIR = process.env.FPL_LOOP_STATE || "/workspace/.spawn/fpl-gw-loop";
const SECRETS = path.join(process.env.HOME || "/home/node", ".fpl", "secrets.env");
const API = "https://fantasy.premierleague.com/api";
const HORIZON = 6; // gameweeks in the "next six" calculation
const REG = 0.5; // attacking rates shrunk halfway to the positional mean (GW3 method)
const SHR = 0.5; // team attack/defence factors shrunk halfway to 1

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : dflt;
};
const GW = Number(opt("gw"));
if (!GW) {
  console.error("usage: proposal-page.mjs --gw <N> [--proposal file] [--notes file] [--session url] [--out file] [--publish]");
  process.exit(2);
}
const PUBLISH = args.includes("--publish");
const proposalPath = opt("proposal", path.join(STATE_DIR, "proposals", `gw${GW}.json`));
const proposal = JSON.parse(fs.readFileSync(proposalPath, "utf8"));
if (proposal.error) {
  console.error(`proposal for GW${GW} is an error record (${proposal.error}); nothing to render`);
  process.exit(1);
}
const notesPath = opt("notes");
const notes = notesPath ? JSON.parse(fs.readFileSync(notesPath, "utf8")) : proposal.notes || {};
const SESSION = opt("session", proposal.session_url || "");
const communityPath = opt("community", gwPath(GW));
const PUT = args.includes("--put") || PUBLISH;
let DOC_ID = opt("doc-id", `gw${GW}`);

// ----------------------------------------------------------------------------- io
function readSecrets() {
  const out = {};
  try {
    for (const raw of fs.readFileSync(SECRETS, "utf8").split("\n")) {
      const line = raw.replace(/^export\s+/, "").trim();
      const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
      if (!m) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      out[m[1]] = v;
    }
  } catch {
    /* public endpoints still work */
  }
  return out;
}
const secrets = readSecrets();
const ENTRY = process.env.FPL_MANAGER_ID || secrets.FPL_MANAGER_ID;

async function fetchJson(endpoint) {
  const sep = endpoint.includes("?") ? "&" : "?";
  const url = `${API}/${endpoint}${sep}_cb=${Date.now()}${process.pid}`;
  const headers = {
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
    "User-Agent": "FPL-MCP-Server/1.0 (+https://fantasy.premierleague.com)",
    Origin: "https://fantasy.premierleague.com",
    Referer: "https://fantasy.premierleague.com/",
  };
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(25000) });
      if (!res.ok) throw new Error(`${endpoint} -> HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      if (attempt >= 2) throw e;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
}

// ----------------------------------------------------------------------------- data
const [boot, fixturesAll] = await Promise.all([fetchJson("bootstrap-static/"), fetchJson("fixtures/")]);
const ev = boot.events.find((e) => e.id === GW);
if (!ev) throw new Error(`no event ${GW} in bootstrap`);
const seasonStart = new Date(boot.events[0].deadline_time).getUTCFullYear();
const SEASON = opt("season", proposal.season || `${seasonStart}-${String(seasonStart + 1).slice(2)}`);
const teamShort = Object.fromEntries(boot.teams.map((t) => [t.id, t.short_name]));
const teamName = Object.fromEntries(boot.teams.map((t) => [t.id, t.name]));
const el = Object.fromEntries(boot.elements.map((p) => [p.id, p]));
const POS = { 1: "GK", 2: "DEF", 3: "MID", 4: "FWD" };
let entryName = "";
if (ENTRY) {
  try {
    entryName = (await fetchJson(`entry/${ENTRY}/`)).name;
  } catch {
    /* name is decoration */
  }
}

// Who is who: proposed fifteen, current fifteen (proposal with transfers undone).
const xi = proposal.xi || [];
const bench = proposal.bench || [];
const squad = [...xi, ...bench];
const ins = new Set((proposal.transfers || []).map((t) => t.in));
const outs = (proposal.transfers || []).map((t) => t.out);
const current = [...squad.filter((id) => !ins.has(id)), ...outs];
for (const id of [...squad, ...outs]) if (!el[id]) throw new Error(`element ${id} not in bootstrap`);

// ---- the calculation (GW3 model, as used in the GW6 research run) ----------
// finished_provisional too: while a gameweek is being played the players' minutes and xG are
// already in bootstrap, but `finished` stays false until FPL confirms the bonus. Counting only
// `finished` would divide seventeen games of xG by sixteen.
const finished = fixturesAll.filter((f) => f.finished || f.finished_provisional);
const games = Object.fromEntries(boot.teams.map((t) => [t.id, 0]));
for (const f of finished) {
  games[f.team_h]++;
  games[f.team_a]++;
}
const tx = Object.fromEntries(boot.teams.map((t) => [t.id, { f: 0, a: 0 }]));
for (const e of boot.elements) {
  tx[e.team].f += Number(e.expected_goals) || 0;
  tx[e.team].a += (Number(e.expected_goals_conceded) || 0) / 11;
}
const ids = boot.teams.map((t) => t.id);
const perGame = (t, k) => tx[t][k] / Math.max(1, games[t]);
const lgFor = ids.reduce((s, t) => s + perGame(t, "f"), 0) / ids.length;
const lgAg = ids.reduce((s, t) => s + perGame(t, "a"), 0) / ids.length;
const ATT = Object.fromEntries(ids.map((t) => [t, 1 + SHR * (perGame(t, "f") / lgFor - 1)]));
const DEFF = Object.fromEntries(ids.map((t) => [t, 1 + SHR * (perGame(t, "a") / lgAg - 1)]));
const MU = (lgFor + lgAg) / 2;
const posAvg = {};
for (const p of [2, 3, 4]) {
  const L = boot.elements.filter((e) => e.element_type === p && e.minutes >= 300);
  const n = Math.max(1, L.length);
  posAvg[p] = {
    xg: L.reduce((s, e) => s + Number(e.expected_goals_per_90), 0) / n,
    xa: L.reduce((s, e) => s + Number(e.expected_assists_per_90), 0) / n,
  };
}
const GV = { 1: 6, 2: 6, 3: 5, 4: 4 };
const CSV = { 1: 4, 2: 4, 3: 1, 4: 0 };
const THR = { 2: 10, 3: 12, 4: 12 };
const gwFixtures = (team, g) =>
  fixturesAll.filter((f) => f.event === g && (f.team_h === team || f.team_a === team)).map((f) => ({ opp: f.team_h === team ? f.team_a : f.team_h, home: f.team_h === team, fdr: f.team_h === team ? f.team_h_difficulty : f.team_a_difficulty, kickoff: f.kickoff_time }));

function pStart(e, g) {
  const ov = notes.players?.[e.id]?.avail?.[g];
  const base = e.minutes ? Math.min(1, e.minutes / (90 * Math.max(1, games[e.team]))) : 0;
  if (ov != null) return base * ov;
  if (["u", "n", "s"].includes(e.status)) return 0;
  if (e.status === "i") return g <= GW + 1 ? 0 : base * 0.6;
  if (e.status === "d") {
    const c = (e.chance_of_playing_next_round ?? 0) / 100;
    return base * (g === GW ? c : Math.min(1, c + 0.2));
  }
  return base;
}
function xpFix(e, opp, home, ps) {
  const pos = e.element_type;
  let xg = Number(e.expected_goals_per_90) || 0;
  let xa = Number(e.expected_assists_per_90) || 0;
  if (pos !== 1) {
    xg = (1 - REG) * xg + REG * posAvg[pos].xg;
    xa = (1 - REG) * xa + REG * posAvg[pos].xa;
  }
  const m = DEFF[opp] * (home ? 1.1 : 0.9);
  const att = (xg * GV[pos] + xa * 3) * m;
  const la = MU * DEFF[e.team] * ATT[opp] * (home ? 0.9 : 1.1);
  const pcs = Math.exp(-la);
  const cs = pcs * CSV[pos];
  const pen = pos <= 2 ? -0.5 * la : 0;
  const dc90 = Number(e.defensive_contribution_per_90) || 0;
  const pdc = pos === 1 ? 0 : Math.max(0.03, Math.min(0.8, 0.5 + (dc90 / THR[pos] - 1) * 1.5));
  const saves = pos === 1 ? 0.3 + 0.4 * la : 0;
  const bonus = 0.25 + 0.5 * (xg + xa) * m + (pos <= 2 ? 0.3 : 0) * pcs;
  // A booking is -1 (GW16 #2): the season's yellows per start. Capped at one, since a
  // player booked mostly as a substitute can have more cards than starts.
  const card = Math.min(1, (e.yellow_cards || 0) / Math.max(1, e.starts || 0));
  return { total: ps * (2 + att + cs + pen + 2 * pdc + saves + bonus - card), att: ps * att, pcs, ps };
}
function calc(e) {
  const per = [];
  for (let g = GW; g < GW + HORIZON; g++) {
    const fx = gwFixtures(e.team, g);
    const ps = pStart(e, g);
    const parts = fx.map((f) => xpFix(e, f.opp, f.home, ps));
    per.push({ gw: g, xp: parts.reduce((s, p) => s + p.total, 0), att: parts.reduce((s, p) => s + p.att, 0), pcs: parts[0]?.pcs ?? null, ps, fx: fx.map((f) => ({ opp: teamShort[f.opp], home: f.home, fdr: f.fdr })) });
  }
  return { gw: per[0].xp, six: per.reduce((s, p) => s + p.xp, 0), per };
}

// Best XI + captain for a set of fifteen, by calculated points (formation rules).
function bestXi(idsIn, key) {
  const by = { 1: [], 2: [], 3: [], 4: [] };
  for (const id of idsIn) by[el[id].element_type].push(id);
  for (const p in by) by[p].sort((a, b) => key(b) - key(a));
  let best = null;
  for (let d = 3; d <= 5; d++)
    for (let m = 2; m <= 5; m++) {
      const f = 10 - d - m;
      if (f < 1 || f > 3 || by[2].length < d || by[3].length < m || by[4].length < f || !by[1].length) continue;
      const pick = [by[1][0], ...by[2].slice(0, d), ...by[3].slice(0, m), ...by[4].slice(0, f)];
      const cap = pick.filter((id) => el[id].element_type >= 3).sort((a, b) => key(b) - key(a))[0] ?? pick[0];
      const total = pick.reduce((s, id) => s + key(id), 0) + key(cap);
      if (!best || total > best.total) best = { total, pick, cap, shape: `${d}-${m}-${f}` };
    }
  return best;
}

// ---- per-player detail ------------------------------------------------------
const everyone = [...new Set([...squad, ...outs])];
const summaries = {};
for (let i = 0; i < everyone.length; i += 6) {
  const chunk = everyone.slice(i, i + 6);
  const res = await Promise.all(chunk.map((id) => fetchJson(`element-summary/${id}/`)));
  chunk.forEach((id, j) => (summaries[id] = res[j]));
}
function teamForm(team, n = 5) {
  return finished
    .filter((f) => f.team_h === team || f.team_a === team)
    .sort((a, b) => a.event - b.event)
    .slice(-n)
    .map((f) => {
      const home = f.team_h === team;
      const gf = home ? f.team_h_score : f.team_a_score;
      const ga = home ? f.team_a_score : f.team_h_score;
      return { gw: f.event, opp: teamShort[home ? f.team_a : f.team_h], home, gf, ga, r: gf > ga ? "W" : gf < ga ? "L" : "D" };
    });
}
const calcs = {};
for (const id of everyone) calcs[id] = calc(el[id]);

// ---- the blend: calc + the consensus from the community doc --------------------
let community = readJson(communityPath);
let communityNote = "";
if (community && community.gw !== GW) {
  communityNote = `${communityPath} is GW${community.gw}, not GW${GW}: ignored`;
  community = null;
} else if (!community) communityNote = `no community doc at ${communityPath}`;
const wOverride = opt("w");
// An override still names what the weight doc says, so a capped w (GW15 #2) shows both numbers.
const weight = wOverride != null ? { w: Number(wOverride), method: "override", from: "--w", doc: readWeight() } : readWeight();
if (!(weight.w >= 0 && weight.w <= 1)) throw new Error(`w ${weight.w} is not between 0 and 1`);
const W = weight.w;
const cp = community?.players || {};
const consOf = (id) => cp[id]?.consensus?.mean ?? null;
// Everyone the page shows plus everyone the doc has, so the calibration gets a
// calc for every player a source projected, not only the ones we own.
for (const id of Object.keys(cp).map(Number)) if (el[id] && !calcs[id]) calcs[id] = calc(el[id]);
const dec = {};
for (const id of Object.keys(calcs).map(Number)) {
  const c = calcs[id];
  const b = blend(c.gw, consOf(id), W);
  dec[id] = { calc: r2(c.gw), consensus: consOf(id), w: W, blended: r2(b), calc_six: r2(c.six), blended_six: r2(c.six + b - c.gw) };
}
const B = (id) => dec[id].blended;
const B6 = (id) => dec[id].blended_six;

const players = {};
for (const id of everyone) {
  const e = el[id];
  const s = summaries[id];
  const hist = (s.history || []).slice().sort((a, b) => a.round - b.round);
  const last5 = hist.slice(-5).map((h) => {
    const home = h.was_home;
    const gf = home ? h.team_h_score : h.team_a_score;
    const ga = home ? h.team_a_score : h.team_h_score;
    return { gw: h.round, opp: teamShort[h.opponent_team], home, gf, ga, r: gf > ga ? "W" : gf < ga ? "L" : "D", pts: h.total_points, min: h.minutes, g: h.goals_scored, a: h.assists, cs: h.clean_sheets, bonus: h.bonus, dc: h.defensive_contribution, xgi: Number(h.expected_goal_involvements) };
  });
  const next = (s.fixtures || []).slice(0, HORIZON).map((f) => ({ gw: f.event, opp: teamShort[f.is_home ? f.team_a : f.team_h], home: f.is_home, fdr: f.difficulty }));
  const thisFx = gwFixtures(e.team, GW)[0];
  const matchup = thisFx
    ? (() => {
        const hk = thisFx.home ? `${teamShort[e.team]}-${teamShort[thisFx.opp]}` : `${teamShort[thisFx.opp]}-${teamShort[e.team]}`;
        const met = finished.filter((f) => (f.team_h === e.team && f.team_a === thisFx.opp) || (f.team_a === e.team && f.team_h === thisFx.opp)).map((f) => `GW${f.event}: ${teamShort[f.team_h]} ${f.team_h_score}-${f.team_a_score} ${teamShort[f.team_a]}`);
        const vsOpp = hist.filter((h) => h.opponent_team === thisFx.opp).map((h) => `GW${h.round}: ${h.total_points} pts`);
        return { opp: teamShort[thisFx.opp], oppName: teamName[thisFx.opp], home: thisFx.home, fdr: thisFx.fdr, kickoff: thisFx.kickoff, oppForm: teamForm(thisFx.opp), ownForm: teamForm(e.team), h2h: notes.h2h?.[hk] || null, metThisSeason: met, playerVsOpp: vsOpp };
      })()
    : null;
  const past = (s.history_past || []).slice(-1)[0] || null;
  const n = notes.players?.[id] || {};
  players[id] = {
    id,
    name: e.web_name,
    full: `${e.first_name} ${e.second_name}`,
    team: teamShort[e.team],
    teamName: teamName[e.team],
    pos: POS[e.element_type],
    posN: e.element_type,
    price: e.now_cost / 10,
    own: Number(e.selected_by_percent),
    status: e.status,
    chance: e.chance_of_playing_next_round,
    news: e.news || "",
    newsAdded: e.news_added ? e.news_added.slice(0, 10) : "",
    total: e.total_points,
    ppg: Number(e.points_per_game),
    form: Number(e.form),
    minutes: e.minutes,
    starts: e.starts,
    teamGames: games[e.team],
    goals: e.goals_scored,
    assists: e.assists,
    cs: e.clean_sheets,
    bonus: e.bonus,
    xgi90: Number(e.expected_goal_involvements_per_90),
    xg: Number(e.expected_goals),
    xa: Number(e.expected_assists),
    dc90: Number(e.defensive_contribution_per_90),
    saves: e.saves,
    saves90: Number(e.saves_per_90) || 0,
    lastSeason: past ? { name: past.season_name, pts: past.total_points, min: past.minutes } : null,
    role: ins.has(id) ? "in" : outs.includes(id) ? "out" : "kept",
    slot: xi.includes(id) ? "xi" : bench.includes(id) ? "bench" : "sold",
    benchOrder: bench.indexOf(id) >= 0 ? bench.indexOf(id) + 1 : null,
    captain: proposal.captain === id,
    vice: proposal.vice === id,
    last5,
    next,
    matchup,
    calc: { gw: calcs[id].gw, six: calcs[id].six, per: calcs[id].per },
    dec: dec[id],
    crowd: cp[id]?.crowd || null,
    cons: cp[id]?.consensus || null,
    stances: cp[id]?.stances || [],
    why: n.why || [],
    noteNews: n.news || null,
    availOverride: n.avail || null,
  };
}

// Every comparison on the blended number (calc alone where there is no consensus).
const propXi = xi.reduce((s, id) => s + B(id), 0) + (proposal.captain ? B(proposal.captain) : 0);
const propXi6 = bestXi(squad, B6);
const keepXi = bestXi(current, B);
const keepXi6 = bestXi(current, B6);

// The armband on the blended number, then GW6's rule: under 0.5 behind the
// field's captain (most captained by the top 50), captain the field's man.
const capPool = xi.filter((id) => el[id].element_type >= 3);
const blendCap = capPool.slice().sort((a, b) => B(b) - B(a))[0] ?? null;
const fieldCapId = Object.entries(cp).filter(([, p]) => p.crowd?.top50_captained).sort((a, b) => b[1].crowd.top50_captained - a[1].crowd.top50_captained)[0]?.[0];
const fieldCap = fieldCapId ? Number(fieldCapId) : null;
let armband = null;
if (blendCap) {
  const inXi = fieldCap != null && xi.includes(fieldCap);
  const gap = inXi ? B(blendCap) - B(fieldCap) : null;
  const pick = inXi && fieldCap !== blendCap && gap < 0.5 ? fieldCap : blendCap;
  armband = {
    blendCap,
    fieldCap,
    fieldN: fieldCap != null ? cp[fieldCap].crowd.top50_captained : null,
    topN: community?.top50?.n ?? null,
    fieldInXi: inXi,
    gap,
    pick,
    proposed: proposal.captain,
  };
}

// "The crowd says": a pick most of this week's stance sources are against. Owned
// or incoming players they say sell/avoid, and a captain other than ours.
const nStanceSrc = new Set(Object.values(cp).flatMap((p) => (p.stances || []).map((s) => s.source))).size;
const crowdBar = Math.max(2, Math.ceil((nStanceSrc * 4) / 6));
const crowdSays = [];
if (nStanceSrc) {
  for (const id of squad) {
    const sc = stanceCounts(cp[id]?.stances);
    const against = sc.sell + sc.avoid;
    if (against >= crowdBar) crowdSays.push({ id, kind: ins.has(id) ? "buying" : "keeping", n: against, of: nStanceSrc, stance: sc.sell >= sc.avoid ? "sell" : "avoid" });
  }
  for (const [k, p] of Object.entries(cp)) {
    const id = Number(k);
    const sc = stanceCounts(p.stances);
    if (id !== proposal.captain && sc.captain >= crowdBar) crowdSays.push({ id, kind: "captain", n: sc.captain, of: nStanceSrc, stance: "captain", name: el[id].web_name, owned: squad.includes(id) });
  }
}
const transfersOut = (proposal.transfers || []).map((t) => ({ out: t.out, in: t.in }));
const priceOut = outs.reduce((s, id) => s + el[id].now_cost, 0) / 10;
const priceIn = [...ins].reduce((s, id) => s + el[id].now_cost, 0) / 10;

// ---- prices -------------------------------------------------------------------
// Which way each price is going, read from this round's transfers (the API has no
// forecast). Net transfers since the last deadline, as a share of the player's
// current owners, is what moves FPL prices; past PRESSURE either way (and at least
// MIN_NET managers) it reads as rising or falling, otherwise this round's price
// change decides, otherwise flat. A signal, not a prediction.
const PRESSURE = 0.02;
const MIN_NET = 10000;
function priceTrend(e) {
  const owners = (Number(e.selected_by_percent) / 100) * (boot.total_players || 0);
  const net = (e.transfers_in_event || 0) - (e.transfers_out_event || 0);
  const share = owners > 0 ? net / owners : 0;
  const trend =
    Math.abs(net) >= MIN_NET && share >= PRESSURE ? "rising"
    : Math.abs(net) >= MIN_NET && share <= -PRESSURE ? "falling"
    : e.cost_change_event > 0 ? "rising"
    : e.cost_change_event < 0 ? "falling"
    : "flat";
  return { now: e.now_cost / 10, round: e.cost_change_event / 10, season: e.cost_change_start / 10, net, share, trend };
}
// What we paid and what we would get back: the authenticated my-team has both;
// without a token, derived from the public transfer history (last buy price, or
// the season-start price for a player never transferred in) with FPL's rule that
// a sale keeps half the rise, rounded down to £0.1m, and all of a fall.
// The chips still to play, from the same my-team call (null without a token).
let myChips = null;
async function ownedPrices() {
  const out = {};
  const XAUTH = process.env.FPL_X_API_AUTH || secrets.FPL_X_API_AUTH;
  if (ENTRY && XAUTH) {
    try {
      const res = await fetch(`${API}/my-team/${ENTRY}/?_cb=${Date.now()}`, {
        headers: { "X-Api-Authorization": XAUTH, "User-Agent": "FPL-MCP-Server/1.0 (+https://fantasy.premierleague.com)", Origin: "https://fantasy.premierleague.com", Referer: "https://fantasy.premierleague.com/", "Cache-Control": "no-cache" },
        signal: AbortSignal.timeout(25000),
      });
      if (res.ok) {
        const mt = await res.json();
        if (Array.isArray(mt.chips)) myChips = mt.chips;
        for (const pk of mt.picks || []) out[pk.element] = { bought: pk.purchase_price / 10, sell: pk.selling_price / 10, source: "my-team" };
        if (Object.keys(out).length) return out;
      }
    } catch {
      /* fall through to the public derivation */
    }
  }
  let hist = [];
  if (ENTRY) {
    try {
      hist = await fetchJson(`entry/${ENTRY}/transfers/`);
    } catch {
      /* no history: season-start prices */
    }
  }
  for (const id of current) {
    const e = el[id];
    const buy = hist.filter((t) => t.element_in === id).sort((a, b) => b.time.localeCompare(a.time))[0];
    const bought = buy ? buy.element_in_cost : e.now_cost - e.cost_change_start;
    const sell = e.now_cost > bought ? bought + Math.floor((e.now_cost - bought) / 2) : e.now_cost;
    out[id] = { bought: bought / 10, sell: sell / 10, source: "derived" };
  }
  return out;
}
const owned = await ownedPrices();
const prices = {};
for (const id of everyone) {
  const o = current.includes(id) ? owned[id] || null : null;
  prices[id] = { ...priceTrend(el[id]), bought: o?.bought ?? null, sell: o?.sell ?? null, source: o?.source ?? null };
}
const ownedIds = current.filter((id) => prices[id].sell != null);
const priceSummary = {
  value: current.reduce((s, id) => s + el[id].now_cost, 0) / 10,
  sellValue: ownedIds.length === current.length ? Math.round(ownedIds.reduce((s, id) => s + prices[id].sell * 10, 0)) / 10 : null,
  paid: ownedIds.length === current.length ? Math.round(ownedIds.reduce((s, id) => s + prices[id].bought * 10, 0)) / 10 : null,
  source: ownedIds.length ? prices[ownedIds[0]].source : null,
  pressure: PRESSURE,
  minNet: MIN_NET,
};

const data = {
  gw: GW,
  season: SEASON,
  entryName,
  deadline: ev.deadline_time,
  generated: new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC",
  built: new Date().toISOString(),
  brand: BRAND_VERSION,
  summary: proposal.summary || "",
  chip: proposal.chip || null,
  // what is left to play, and the plan for each ("chip_plan": {"bboost": "GW19", "note": "..."})
  chipsLeft: myChips ? myChips.filter((c) => c.status_for_entry === "available").map((c) => ({ name: c.name, stop: c.stop_event, plan: proposal.chip_plan?.[c.name] || null })) : null,
  chipsPlayed: myChips ? myChips.filter((c) => c.status_for_entry === "played").map((c) => ({ name: c.name, gws: c.played_by_entry || [] })) : null,
  chipNote: proposal.chip_plan?.note || null,
  hit: proposal.hit || 0,
  prUrl: proposal.pr_url || "",
  session: SESSION,
  zeroAlt: proposal.zero_transfer_alternative || "",
  bankAfter: proposal.bank_after ?? null,
  xi,
  bench,
  outs,
  captain: proposal.captain,
  vice: proposal.vice,
  transfers: transfersOut,
  priceOut,
  priceIn,
  blend: {
    w: W,
    method: weight.method,
    // the reader is on a phone: name the weight doc, never a path inside the box
    from: weight.from && weight.from.startsWith("/") ? "the weight doc" : weight.from,
    nGws: weight.gws?.length ?? null,
    errCalc: weight.err_calc ?? null,
    errCons: weight.err_consensus ?? null,
    doc: weight.doc && weight.doc.method !== "none" ? { w: weight.doc.w, method: weight.doc.method, nGws: weight.doc.gws?.length ?? null, errCalc: weight.doc.err_calc ?? null, errCons: weight.doc.err_consensus ?? null } : null,
    community: community ? communityPath : null,
    communityNote,
    top50: community?.top50 || null,
    nCons: Object.values(cp).filter((p) => p.consensus).length,
    consSources: [...new Set(Object.values(cp).flatMap((p) => (p.consensus?.projections || []).map((x) => x.source)))],
    nStanceSrc,
    crowdBar,
    // the players with a consensus the page does not otherwise show: candidates
    others: Object.keys(cp)
      .map(Number)
      .filter((id) => !everyone.includes(id) && cp[id].consensus)
      .map((id) => ({ id, name: el[id].web_name, team: teamShort[el[id].team], pos: POS[el[id].element_type], price: el[id].now_cost / 10, dec: dec[id], crowd: cp[id].crowd, cons: cp[id].consensus, stances: cp[id].stances || [] })),
  },
  armband: armband && { ...armband, blendCapName: el[armband.blendCap].web_name, fieldCapName: armband.fieldCap ? el[armband.fieldCap].web_name : null, pickName: el[armband.pick].web_name, proposedName: el[armband.proposed]?.web_name || null, blendCapB: B(armband.blendCap), fieldCapB: armband.fieldInXi ? B(armband.fieldCap) : null },
  crowdSays: crowdSays.map((c) => ({ ...c, name: el[c.id].web_name })),
  calcSummary: {
    propGw: propXi,
    keepGw: keepXi?.total ?? null,
    keepShape: keepXi?.shape,
    keepCap: keepXi ? el[keepXi.cap].web_name : null,
    prop6: propXi6?.total ?? null,
    keep6: keepXi6?.total ?? null,
  },
  players,
  prices,
  priceSummary,
  current,
  horizon: HORIZON,
};

// ----------------------------------------------------------------------------- html
const html = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>FPL GW${GW} proposal${entryName ? " · " + esc(entryName) : ""}</title>
${brandHead()}
<style>
/* page-specific, semantic tokens only */
section{margin-top:var(--space-7)}
section>h2:first-child{margin-top:0}
h3{font-size:var(--step-0);font-family:var(--font-body);font-weight:700;margin:var(--space-4) 0 var(--space-1)}
.callout{margin-top:var(--space-5)}
.calc{display:inline-block;font:600 var(--step--2)/1.4 var(--font-code);color:var(--warn);background:var(--warn-soft);border-radius:var(--radius);padding:0 4px;vertical-align:1px}
.blend{display:inline-block;font:600 var(--step--2)/1.4 var(--font-code);color:var(--info);background:var(--info-soft);border-radius:var(--radius);padding:0 4px;vertical-align:1px}
.readout dt .calc,.readout dt .blend{margin-left:6px}
.readout dd.v{margin:0;font:700 var(--step-1)/1.2 var(--font-body);text-align:right;grid-row:span 2;align-self:center}
.readout dd.rn .st{margin-right:4px;vertical-align:1px}
.chartbox{padding:12px 8px 6px}
.chart text{font:11px var(--font-code);fill:var(--text-muted)}
.chart text.lab{fill:var(--text)}
.mark:hover,.mark:focus{opacity:.82;outline:none}
#tip{position:fixed;pointer-events:none;background:var(--text);color:var(--bg);font:12px/1.4 var(--font-code);padding:6px 8px;border-radius:var(--radius);display:none;max-width:260px;z-index:9}
#tip b{font-family:var(--font-body);font-size:var(--step--1)}
/* FPL difficulty 1 to 5: the brand's diverging pair, tram blue (easy) to oker (hard), through grey */
.fdr,.f1,.f2,.f3,.f4,.f5{border-radius:var(--radius)}
.f1{background:var(--series-1);color:var(--on-accent)}
.f2{background:color-mix(in srgb,var(--series-1) 35%,var(--surface));color:var(--text)}
.f3{background:var(--sunken);color:var(--text)}
.f4{background:color-mix(in srgb,var(--series-5) 35%,var(--surface));color:var(--text)}
.f5{background:var(--series-5);color:var(--on-signal)}
.fdr{display:inline-block;min-width:20px;text-align:center;font:600 var(--step--2)/1.6 var(--font-code);margin-left:3px}
/* the pitch */
.pitch{position:relative;background:var(--plate-gran-soft);border:1px solid var(--line-strong);border-radius:var(--radius);padding:var(--space-3) 2px var(--space-2);overflow:hidden}
.pitch .marks{position:absolute;left:50%;top:-1px;width:120px;height:60px;margin-left:-60px;color:var(--line-strong)}
.pitch::after{content:"";position:absolute;left:22%;right:22%;bottom:-1px;height:54px;border:1px solid var(--line-strong);border-bottom:0}
.prow{display:flex;justify-content:space-evenly;gap:2px;margin:6px 0 12px;position:relative;z-index:1}
.shirt{width:19%;max-width:104px;text-align:center;color:var(--text);cursor:pointer;background:none;border:0;padding:0;font:inherit}
.shirt .kit{position:relative;margin:0 auto 4px;width:40px;height:40px;border-radius:var(--radius);background:var(--surface);color:var(--text);display:flex;align-items:center;justify-content:center;font:700 var(--step--2)/1 var(--font-body);border:2px solid var(--line-strong)}
.shirt.in .kit{border:3px solid var(--accent)}
.shirt .badge{position:absolute;top:-8px;right:-10px;width:18px;height:18px;border-radius:var(--radius);background:var(--text);color:var(--bg);font:700 11px/18px var(--font-body)}
.shirt .nm{display:block;background:var(--surface);border:1px solid var(--line);border-bottom:0;font:600 var(--step--2)/1.5 var(--font-body);padding:0 2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.shirt .fx{display:block;font:600 11px/1.5 var(--font-code);padding:0 2px}
.shirt .xp{display:block;font:11px/1.4 var(--font-code);color:var(--text);margin-top:2px}
.benchrow .shirt{width:24%}
.benchrow{display:flex;justify-content:space-evenly;gap:2px;margin-top:var(--space-2);padding:var(--space-3) 2px var(--space-2);background:var(--sunken);border:1px dashed var(--line-strong);border-radius:var(--radius)}
.legend .sq{display:inline-block;width:12px;height:12px;border-radius:var(--radius);background:var(--surface);border:2px solid var(--line-strong);margin-right:6px;vertical-align:-1px}
.legend .sq.in{border:3px solid var(--accent)}
.tbl td.up{color:var(--ok)}
.tbl td.dn{color:var(--fault)}
/* role tags: in = tram blue, kept = quiet, out = struck */
.tag{display:inline-block;font:700 var(--step--2)/1 var(--font-body);letter-spacing:.03em;border-radius:var(--radius);padding:3px 5px;vertical-align:2px;white-space:nowrap}
.tag.in{background:var(--accent);color:var(--on-accent)}
.tag.kept{color:var(--text-muted);border:1px solid var(--line);padding:2px 4px}
.tag.out{background:var(--sunken);color:var(--text-muted);text-decoration:line-through}
.tag.c{background:var(--text);color:var(--bg)}
/* transfers: out -> in */
.tr{display:grid;grid-template-columns:1fr 22px 1fr;gap:6px;align-items:stretch;margin-bottom:var(--space-2)}
.tr .arrow{display:flex;align-items:center;justify-content:center;color:var(--text-muted);font-size:var(--step-1)}
.pm{display:flex;flex-direction:column;gap:2px;width:100%;text-align:left;background:var(--surface);border:1px solid var(--line);border-radius:var(--radius);padding:8px;font:inherit;font-size:var(--step--1);color:inherit;cursor:pointer}
.pm b{font-size:var(--step-0)}
.pm .m{color:var(--text-muted)}
.pm .tag{align-self:flex-start;margin-bottom:2px}
.chips{display:flex;flex-wrap:wrap;gap:6px}
.chip{min-height:32px;padding:0 10px;border:1px solid var(--line-strong);border-radius:var(--radius);background:var(--surface);color:var(--text);font:inherit;font-size:var(--step--1);cursor:pointer}
/* player cards: rows that open */
.cards{border-top:1px solid var(--line)}
details.pc{border-bottom:1px solid var(--line)}
details.pc>summary{list-style:none;cursor:pointer;min-height:var(--row);padding:10px 0;display:flex;gap:10px;align-items:center}
details.pc>summary::-webkit-details-marker{display:none}
details.pc>summary .glyph{color:var(--text-muted);transition:transform .15s var(--ease)}
details.pc[open]>summary .glyph{transform:rotate(180deg)}
#cons-fold>summary{list-style:none;min-height:var(--row);display:flex;gap:8px;align-items:center;color:var(--text);font-weight:600}
#cons-fold>summary::-webkit-details-marker{display:none}
#cons-fold>summary .glyph{transition:transform .15s var(--ease)}
#cons-fold[open]>summary .glyph{transform:rotate(180deg)}
.sumname{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
.sumname .t{font-weight:700;line-height:1.3}
.sumname .t .tag,.sumname .t .st{margin-left:4px}
.sumname .m{color:var(--text-muted);font-size:var(--step--1);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sumxp{text-align:right;display:flex;flex-direction:column;align-items:flex-end;gap:2px}
.sumxp .num{font-size:var(--step-1);color:var(--text)}
.pcb{padding:0 0 var(--space-4)}
.pcb .readout{margin-top:var(--space-2)}
.news{background:var(--warn-soft);color:var(--warn);border-radius:var(--radius);padding:8px 10px;font-size:var(--step--1);margin:0 0 var(--space-2)}
.strip{display:grid;grid-template-columns:repeat(6,1fr);gap:3px;text-align:center;font:600 var(--step--2)/1.3 var(--font-code)}
.strip div{padding:4px 0}
@media (max-width:479px){.strip{grid-template-columns:repeat(3,1fr)}}
.strip small{display:block;font-size:var(--step--2);font-weight:400}
.res{display:inline-block;min-width:18px;text-align:center;border-radius:var(--radius);font:700 11px/1.5 var(--font-code);margin-right:3px}
.res.W{background:var(--ok-soft);color:var(--ok)}
.res.L{background:var(--fault-soft);color:var(--fault)}
.res.D{background:var(--sunken);color:var(--text-muted)}
.form{font-size:var(--step--1);margin:0 0 var(--space-2)}
.form .sc{font-family:var(--font-code);margin-right:8px}
ul.why{margin:var(--space-1) 0 0;padding-left:18px;font-size:var(--step--1)}
ul.why li{margin-bottom:4px}
.src{color:var(--text-muted)}
.small{font-size:var(--step--1)}
/* feedback */
.fb{display:flex;gap:6px;flex-wrap:wrap;margin-top:var(--space-3);align-items:center}
.fb .btn[aria-pressed="true"]{background:var(--text);color:var(--bg);border-color:var(--text)}
.fb .field{flex:1;min-width:160px}
textarea.field{height:auto;min-height:120px;padding:10px 12px;font:var(--step--1)/1.45 var(--font-code)}
.foot{margin-top:var(--space-7)}
</style>
</head>
<body>
${brandSprite(["g-ok", "g-fault", "g-heal", "g-idle", "a-copy", "a-arrow-up-right", "a-caret-down"])}
<main>
<div class="kick"><span class="plate plate-emoji plate-fjord plate-32" aria-hidden="true">⚽</span><span>FPL ${esc(SEASON)} · GW${GW} proposal${entryName ? " · " + esc(entryName) : ""}</span></div>
<h1 id="title"></h1>
<p class="meta" id="sub"></p>
<aside class="callout" role="note"><p><strong>Calculated, not predicted.</strong> Every <span class="calc">calc</span> number on this page comes from a simple model of this season's underlying
  stats (xG, xA, defensive contributions, team xG for and against, minutes). It does not know about
  injuries beyond the API flag, rotation, penalties, the referee or luck, and single-match
  scores swing far more than it can see: a <span class="num">5.1</span> is routinely a 1 or a 15. Use it to compare
  options against each other, never as a forecast of what a player will score.</p>
  <p id="blend-warn"></p></aside>

<section id="call">
  <h2>The call</h2>
  <p id="call-lede"></p>
  <dl class="readout" id="call-readout"></dl>
</section>

<section id="consensus">
  <h2>Calc against the consensus</h2>
  <p class="cap" id="cons-lede"></p>
  <details class="tv" id="cons-fold"><summary><span id="cons-sum">Show the list</span><svg class="glyph" aria-hidden="true"><use href="#a-caret-down"/></svg></summary><div class="tablewrap"><table class="tbl" id="cons-tbl"></table></div>
  <p class="small" id="cons-note"></p></details>
</section>

<section>
  <h2>On the pitch</h2>
  <p class="cap">Tap a shirt for the player's card. Under each name: this week's opponent (capitals = home) coloured by FPL difficulty, then blended points (calc where no site projects the player).</p>
  <div class="pitch" id="pitch"><svg class="marks" viewBox="0 0 120 60" aria-hidden="true"><path d="M1,0 A59,59 0 0 0 119,0" fill="none" stroke="currentColor" stroke-width="1"/></svg></div>
  <div class="benchrow" id="benchrow"></div>
  <div class="legend">
    <span><i class="sq in"></i>New this week</span>
    <span><i class="sq"></i>Kept</span>
    <span>Difficulty<span class="fdr f1">1</span><span class="fdr f2">2</span><span class="fdr f3">3</span><span class="fdr f4">4</span><span class="fdr f5">5</span></span>
  </div>
</section>

<section>
  <h2 id="tr-h">Transfers</h2>
  <p class="cap" id="tr-lede"></p>
  <div id="transfers"></div>
  <h3 id="kept-h">Kept</h3>
  <div class="chips" id="kept"></div>
</section>

<section id="prices">
  <h2>Prices</h2>
  <p class="cap" id="pr-lede"></p>
  <div class="tablewrap"><table class="tbl" id="pr-tbl"></table></div>
  <p class="small" id="pr-note"></p>
</section>

<section id="players-card">
  <h2>The fifteen</h2>
  <p class="cap">One row per player, in pitch order. Open one to see the last five matches, the next six fixtures, this week's matchup and why the player is here. React on any of them; it lands in the feedback box at the bottom.</p>
  <div class="cards" id="cards"></div>
</section>

<section id="sold-card">
  <h2>Sold</h2>
  <p class="cap">The same rows for everyone going out, so you can see what you give up.</p>
  <div class="cards" id="sold"></div>
</section>

<section id="feedback">
  <h2>Your feedback</h2>
  <p class="cap" id="fb-lede">Reactions from the cards collect here. Add anything general below, copy it, and paste it into the research session.</p>
  <label class="label" for="fb-general">General comment</label>
  <input class="field" id="fb-general" placeholder="On the whole proposal">
  <label class="label" for="fb-out" style="margin-top:var(--space-3)">To paste into the session</label>
  <textarea class="field" id="fb-out" readonly></textarea>
  <div class="acts"><button class="btn btn-p" id="fb-copy" type="button"><svg class="glyph" aria-hidden="true"><use href="#a-copy"/></svg>Copy feedback</button><a class="btn btn-q" id="fb-session" target="_blank" rel="noopener">Open the session <svg class="glyph" aria-hidden="true"><use href="#a-arrow-up-right"/></svg></a><span class="meta" id="fb-status" style="align-self:center"></span></div>
</section>

<details class="tv"><summary>How the calculation works</summary><p class="small" id="method"></p></details>
<details class="tv"><summary>Show everything as a table</summary><div class="tablewrap"><table class="tbl" id="tbl"></table></div></details>
<p class="meta foot" id="foot"></p>
</main>
<div id="tip" role="status"></div>
<script id="data" type="application/json">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>
<script>
const D=JSON.parse(document.getElementById('data').textContent);
const P=D.players;
const NS='http://www.w3.org/2000/svg';
const sv=(t,a,parent)=>{const e=document.createElementNS(NS,t);for(const k in (a||{}))e.setAttribute(k,a[k]);if(parent)parent.appendChild(e);return e;};
const txt=(parent,x,y,s,cls,anchor)=>{const t=sv('text',{x:x,y:y,class:cls||'','text-anchor':anchor||'start','dominant-baseline':'middle'},parent);t.textContent=s;return t;};
const h=(tag,cls,text)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(text!=null)e.textContent=text;return e;};
const f1=n=>(Math.round(n*10)/10).toFixed(1);
const sign=n=>(n>0?'+':'')+n;
const oppTxt=(o,home)=>home?o.toUpperCase():o.toLowerCase();
const use=(id,cls)=>{const s=document.createElementNS(NS,'svg');if(cls)s.setAttribute('class',cls);s.setAttribute('aria-hidden','true');const u=document.createElementNS(NS,'use');u.setAttribute('href','#'+id);s.appendChild(u);return s;};
const chip=(kind,word)=>{const k={ok:['st-ok','g-ok'],fault:['st-fault','g-fault'],warn:['st-warn','g-heal'],idle:['st-idle','g-idle']}[kind];const s=h('span','st '+k[0]);s.appendChild(use(k[1]));s.append(word);return s;};
const tip=document.getElementById('tip');
function bindTip(node,lines){
  const show=e=>{tip.replaceChildren();lines.forEach((l,i)=>{const d=h('div');if(i===0)d.appendChild(h('b',null,l));else d.textContent=l;tip.appendChild(d);});tip.style.display='block';move(e);};
  const move=e=>{tip.style.left=Math.min((e.clientX||0)+12,window.innerWidth-270)+'px';tip.style.top=((e.clientY||0)+14)+'px';};
  const hide=()=>tip.style.display='none';
  node.classList.add('mark');node.setAttribute('tabindex','0');
  node.addEventListener('pointerenter',show);node.addEventListener('pointermove',move);node.addEventListener('pointerleave',hide);
  node.addEventListener('focus',()=>{const r=node.getBoundingClientRect();show({clientX:r.left+r.width/2,clientY:r.top});});node.addEventListener('blur',hide);
}
const calcTag=()=>h('span','calc','calc');
const blendTag=()=>h('span','blend','blend');
const DB=D.blend;
function openCard(id){const d=document.getElementById('card-'+id);if(!d)return;d.open=true;d.scrollIntoView({behavior:'smooth',block:'start'});}

// header
const oslo=(iso,o)=>new Date(iso).toLocaleString('en-GB',Object.assign({timeZone:'Europe/Oslo',weekday:'short',day:'numeric',month:'short',hour:'2-digit',minute:'2-digit',hour12:false},o||{}));
const chipName={wildcard:'Wildcard',freehit:'Free Hit',bboost:'Bench Boost','3xc':'Triple Captain'};
(function(){
  const n=D.transfers.length;
  document.getElementById('title').textContent='GW'+D.gw+': '+(D.chip?(chipName[D.chip]||D.chip)+', ':'')+(n?n+' transfer'+(n>1?'s':''):'no transfers')+(P[D.captain]?', '+P[D.captain].name+' captain':'');
  document.getElementById('sub').textContent='Deadline '+oslo(D.deadline)+', built '+oslo(D.built)+', Oslo time. Every number from the live FPL API.';
})();

// the call
(function(){
  const C=D.calcSummary;
  document.getElementById('call-lede').textContent=D.summary;
  const R=document.getElementById('call-readout');
  const row=(dt,val,rn,isCalc)=>{const d=h('div');const t=h('dt',null,dt);if(isCalc)t.appendChild(blendTag());d.appendChild(t);d.appendChild(h('dd',/^[\d.£m ·+-]+$/.test(val)?'num':'v',val));const r=h('dd','rn');if(typeof rn==='string')r.textContent=rn;else r.append.apply(r,rn);d.appendChild(r);R.appendChild(d);};
  const delta=d=>chip(d>0?'ok':d<0?'fault':'idle',sign(f1(d)));
  const left=D.chipsLeft?(D.chipsLeft.length?'Left: '+D.chipsLeft.map(c=>(chipName[c.name]||c.name)+(c.plan?' (plan '+c.plan+')':'')+', until GW'+c.stop).join('; '):'No chips left in this set')+(D.chipsPlayed&&D.chipsPlayed.length?'. Played: '+D.chipsPlayed.map(c=>(chipName[c.name]||c.name)+' GW'+c.gws.join(', GW')).join(', '):'')+(D.chipNote?'. '+D.chipNote:''):'';
  row('Chip',D.chip?chipName[D.chip]||D.chip:'None',(D.chip==='wildcard'?'Unlimited free transfers this week. ':D.chip==='freehit'?'One week only: the squad goes back to the one before after GW'+D.gw+', and the free transfers are kept. ':'')+left);
  row('Transfers',String(D.transfers.length),(D.hit?'-'+D.hit+' hit':'no hit')+' · £'+f1(D.priceOut)+'m out, £'+f1(D.priceIn)+'m in at today\'s prices'+(D.bankAfter!=null?' · £'+D.bankAfter+'m left':''));
  row('Captain',P[D.captain]?P[D.captain].name:'?','Vice '+(P[D.vice]?P[D.vice].name:'?'));
  if(C.keepGw!=null){const d=C.propGw-C.keepGw;row('GW'+D.gw+' XI points',f1(C.propGw),[delta(d),'vs keeping the squad ('+f1(C.keepGw)+', '+C.keepShape+', C '+C.keepCap+')'],true);}
  // a Free Hit squad lives one week, so its six-week total compares nothing
  if(D.chip!=='freehit'&&C.prop6!=null&&C.keep6!=null){const d=C.prop6-C.keep6;row('Next '+D.horizon+' GWs',f1(C.prop6),[delta(d),'vs keeping the squad ('+f1(C.keep6)+')'],true);}
  const A=D.armband;
  if(A){
    let rn='';
    if(A.fieldCap==null)rn='No field captain in the community doc, so GW6\'s rule has nothing to measure against.';
    else if(!A.fieldInXi)rn='The field captains '+A.fieldCapName+' ('+A.fieldN+' of '+A.topN+' of the top 50), who is not in this XI.';
    else if(A.fieldCap===A.blendCap)rn='Also the field\'s captain ('+A.fieldN+' of '+A.topN+' of the top 50).';
    else rn=A.blendCapName+' '+A.blendCapB.toFixed(2)+' vs the field\'s '+A.fieldCapName+' '+A.fieldCapB.toFixed(2)+' ('+A.fieldN+' of '+A.topN+'): '+(A.gap<0.5?'under 0.5 ahead, GW6\'s rule captains '+A.fieldCapName+'.':'0.5 or more ahead, the blend keeps '+A.blendCapName+'.');
    const parts=[];if(A.pick!==A.proposed)parts.push(chip('warn','not the proposal\'s '+(A.proposedName||'?')));parts.push(rn);
    row('Armband on the blend',A.pickName,parts,true);
  }
  if(D.crowdSays.length){
    const cs=h('div');cs.style.marginTop='var(--space-4)';cs.appendChild(h('h3',null,'The crowd says'));const ul=h('ul','why');
    D.crowdSays.forEach(c=>{ul.appendChild(h('li',null,c.n+' of '+c.of+' sources say '+(c.kind==='captain'?'captain '+c.name+(c.owned?' (we own him, the proposal captains '+(P[D.captain]?P[D.captain].name:'?')+')':' (we do not own him)'):c.stance+' '+c.name+' (we are '+c.kind+' him)')+'. The decision log must answer this.'));});
    cs.appendChild(ul);document.getElementById('call').appendChild(cs);
  }
  const z=h('p');z.style.marginTop='var(--space-4)';z.appendChild(h('strong',null,'If you say no: '));z.append(D.zeroAlt||'keep the squad and roll the free transfer.');document.getElementById('call').appendChild(z);
})();

// pitch
function shirt(id,onBench){
  const p=P[id];const m=p.matchup;
  const b=h('button','shirt '+p.role);b.type='button';
  const kit=h('div','kit',p.team);
  if(p.captain||p.vice){kit.appendChild(h('span','badge',p.captain?'C':'V'));}
  b.appendChild(kit);
  b.appendChild(h('span','nm',p.name));
  b.appendChild(h('span','fx f'+(m?m.fdr:3),m?oppTxt(m.opp,m.home):'blank'));
  b.appendChild(h('span','xp',(onBench?(p.benchOrder+'. '):'')+f1(p.dec.blended)+(p.dec.consensus!=null?' blend':' calc')));
  b.addEventListener('click',()=>openCard(id));
  bindTip(b,[p.name+' · '+p.team+' '+p.pos+' · £'+p.price+'m',(p.role==='in'?'New':'Kept')+' · '+p.total+' pts this season · '+p.own+'% owned',m?('GW'+D.gw+': '+(m.home?'home to ':'away at ')+m.oppName+' (difficulty '+m.fdr+')'):'']);
  return b;
}
(function(){
  const pitch=document.getElementById('pitch');
  for(const pos of [4,3,2,1]){const row=h('div','prow');D.xi.filter(id=>P[id].posN===pos).forEach(id=>row.appendChild(shirt(id,false)));pitch.appendChild(row);}
  const br=document.getElementById('benchrow');D.bench.forEach(id=>br.appendChild(shirt(id,true)));
})();

// transfers + kept
const roleTag=p=>h('span','tag '+p.role,p.role==='in'?'IN':p.role==='out'?'OUT':'KEPT');
function mini(id){
  const p=P[id];const b=h('button','pm');b.type='button';
  b.appendChild(roleTag(p));
  b.appendChild(h('b',null,p.name));
  const pr=D.prices[id];
  b.appendChild(h('span','m',p.team+' '+p.pos+' · £'+p.price+'m'+(pr&&pr.trend!=='flat'?' '+(pr.trend==='rising'?'↑ rising':'↓ falling'):'')+' · '+p.own+'% owned'));
  b.appendChild(h('span','num',p.total+' pts · form '+p.form+' · '+p.minutes+' min'));
  const c=h('span','m');c.appendChild(h('span','num',f1(p.dec.blended)));c.append(' this GW ');if(D.chip!=='freehit'){c.append('· ');c.appendChild(h('span','num',f1(p.dec.blended_six)));c.append(' in '+D.horizon+' GWs ');}c.appendChild(blendTag());b.appendChild(c);
  const c2=h('span','m');c2.append('calc '+f1(p.calc.gw)+(p.dec.consensus!=null?' · consensus '+f1(p.dec.consensus):' · no consensus'));b.appendChild(c2);
  b.addEventListener('click',()=>openCard(id));
  return b;
}
(function(){
  const T=D.transfers;const w=document.getElementById('transfers');
  document.getElementById('tr-h').textContent=T.length?('Transfers: '+T.length+' out, '+T.length+' in'):'Transfers: none';
  const oneWeek=D.chip==='freehit',k6=oneWeek?'blended':'blended_six';
  const d6=T.reduce((s,t)=>s+P[t.in].dec[k6]-P[t.out].dec[k6],0);
  document.getElementById('tr-lede').textContent=T.length?('Out on the left, in on the right. Together the incoming players add '+sign(f1(d6))+' blended points '+(oneWeek?'in GW'+D.gw+', player for player. It is a Free Hit: they are ours for this gameweek only.':'over the next '+D.horizon+' gameweeks.')):'Roll the free transfer.';
  T.forEach(t=>{const r=h('div','tr');r.appendChild(mini(t.out));r.appendChild(h('div','arrow','→'));r.appendChild(mini(t.in));w.appendChild(r);});
  const kept=[...D.xi,...D.bench].filter(id=>P[id].role==='kept');
  document.getElementById('kept-h').textContent='Kept ('+kept.length+')';
  const k=document.getElementById('kept');kept.forEach(id=>{const c=h('button','chip',P[id].name+' · '+P[id].team);c.type='button';c.addEventListener('click',()=>openCard(id));k.appendChild(c);});
})();

// the blend: the warning's second half, and calc against the consensus
const wWord=()=>DB.method==='fixed'?'fixed until '+(DB.nGws!=null?'six gameweeks of actuals ('+DB.nGws+' so far)':'six gameweeks of actuals'):DB.method==='inverse-variance'?'measured: calc missed by '+f1(DB.errCalc)+', the consensus by '+f1(DB.errCons)+' points a player over the last '+DB.nGws+' gameweeks':DB.method==='override'?'set by hand for this page (--w)'+(DB.doc?'; the weight doc says '+DB.doc.w+(DB.doc.method==='inverse-variance'&&DB.doc.errCalc!=null?' (calc missed by '+f1(DB.doc.errCalc)+', the consensus by '+f1(DB.doc.errCons)+' over the last '+DB.doc.nGws+' gameweeks)':' ('+DB.doc.method+')'):''):'no weight doc yet';
const stTxt=sts=>{const c={};const seen={};sts.forEach(s=>{const k=s.source+'|'+s.stance;if(seen[k])return;seen[k]=1;c[s.stance]=(c[s.stance]||0)+1;});return Object.keys(c).map(k=>k+' '+c[k]).join(', ');};
function consLine(p){
  const d=p.dec;const pp=h('p','small');
  if(p.cons&&p.cons.projections.length){pp.append('Consensus '+f1(p.cons.mean)+' from '+p.cons.projections.length+' source'+(p.cons.projections.length>1?'s':'')+' (');
    p.cons.projections.forEach((x,i)=>{if(i)pp.append(', ');const a=h('a',null,x.source+' '+x.value);if(x.url){a.href=x.url;a.target='_blank';a.rel='noopener';}pp.appendChild(a);});
    pp.append('). Blended at w '+DB.w+': '+f1(d.blended)+' this gameweek, '+f1(d.blended_six)+' over '+D.horizon+'. ');}
  else pp.append('No site projects '+p.name+' this week, so the blend is the calc ('+f1(d.calc)+'). ');
  const c=p.crowd;
  if(c){pp.append(c.own_pct+'% owned, net '+sign(c.net_transfers_event)+' this round'+(c.net_share!=null?' ('+(c.net_share*100).toFixed(1)+'% of owners)':'')+(c.top50_fielded!=null&&DB.top50?'; the top '+DB.top50.n+' fielded him '+c.top50_fielded+' times and captained him '+c.top50_captained+' in GW'+DB.top50.event:'')+'. ');}
  if(p.stances&&p.stances.length){pp.append('Stances: '+stTxt(p.stances)+' of '+DB.nStanceSrc+' sources. ');
    p.stances.forEach(s=>{const q=h('span','src');q.append(' '+s.source+': '+s.stance+(s.quote?' "'+s.quote+'"':'')+' ');if(s.url){const a=h('a',null,'source');a.href=s.url;a.target='_blank';a.rel='noopener';q.appendChild(a);}pp.appendChild(q);});}
  return pp;
}
(function(){
  const bw=document.getElementById('blend-warn');
  bw.append('The ');bw.appendChild(blendTag());bw.append(' number mixes the calc with what other sites project for this gameweek (the consensus) at w '+DB.w+' ('+wWord()+'). It is not a forecast either; it is the number this page ranks and picks on.');
  const L=document.getElementById('cons-lede');
  if(!DB.community){L.textContent='No community doc for this gameweek ('+DB.communityNote+'), so every blended number is the calc.';document.getElementById('cons-fold').style.display='none';}
  else L.textContent=DB.nCons+' players have a consensus this week, from '+(DB.consSources.join(', ')||'no source')+'. w = '+DB.w+', '+wWord()+(DB.from&&DB.method!=='override'?' (from '+DB.from+')':'')+'. '+(DB.nStanceSrc?DB.nStanceSrc+' stance sources; '+DB.crowdBar+' or more against a pick puts it under "the crowd says".':'No stance records this week.');
  if(!DB.community)return;
  const t=document.getElementById('cons-tbl');
  const tr=h('tr');['Player','Calc','Cons','Blend','Top 50','Stances'].forEach((c,i)=>tr.appendChild(h('th',i>0&&i<5?'n':null,c)));t.appendChild(tr);
  const rows=[...D.xi,...D.bench,...D.outs].map(id=>({id,p:P[id],role:P[id].role})).concat(DB.others.map(o=>({id:o.id,p:o,role:'cand'})));
  rows.sort((a,b)=>b.p.dec.blended-a.p.dec.blended);
  document.getElementById('cons-sum').textContent='Show the list ('+rows.length+' players)';
  rows.forEach(r=>{const p=r.p;const x=h('tr');const nm=h('td');nm.appendChild(h('b',null,p.name));
    if(r.role==='cand')nm.append(' ',h('span','tag kept','NOT OWNED'));else{if(r.role!=='kept')nm.append(' ',roleTag(p));if(p.captain)nm.append(' ',h('span','tag c','C'));}
    nm.appendChild(h('div','meta',p.team+' '+p.pos+' · £'+p.price+'m'));x.appendChild(nm);
    x.appendChild(h('td','n',f1(p.dec.calc)));x.appendChild(h('td','n',p.dec.consensus!=null?f1(p.dec.consensus):'-'));
    const bd=h('td','n');bd.appendChild(h('b',null,f1(p.dec.blended)));x.appendChild(bd);
    x.appendChild(h('td','n',p.crowd&&p.crowd.top50_fielded!=null?p.crowd.top50_fielded+'F '+p.crowd.top50_captained+'C':'-'));
    x.appendChild(h('td',null,p.stances&&p.stances.length?stTxt(p.stances):''));t.appendChild(x);});
  document.getElementById('cons-note').textContent='Calc, consensus and blend are points for GW'+D.gw+'. Cons is the mean of the sites\' projections (the cards link each one). Top 50: how many of the overall top '+(DB.top50?DB.top50.n:50)+' fielded (F) and captained (C) the player'+(DB.top50?' in GW'+DB.top50.event+', the last gameweek whose picks are public':'')+'. NOT OWNED rows are players a site projects that are not in this proposal.';
})();

// prices
(function(){
  const S=D.priceSummary;const t=document.getElementById('pr-tbl');
  const m1=n=>n==null?'-':'£'+f1(n)+'m';const ch=n=>n?(n>0?'+':'')+f1(n):'0';
  const word=w=>w==='rising'?chip('ok','up'):w==='falling'?chip('fault','down'):chip('idle','flat');
  const k=n=>Math.abs(n)>=1000?(n>0?'+':'')+Math.round(n/1000)+'k':sign(n);
  const ownedNow=D.current.filter(id=>P[id]);
  const rising=ownedNow.filter(id=>D.prices[id].trend==='rising').map(id=>P[id].name);
  const falling=ownedNow.filter(id=>D.prices[id].trend==='falling').map(id=>P[id].name);
  let l='Squad value '+m1(S.value)+(S.sellValue!=null?', '+m1(S.sellValue)+' if sold today (paid '+m1(S.paid)+')':'')+'. ';
  l+=(rising.length?'Rising: '+rising.join(', ')+'. ':'')+(falling.length?'Falling: '+falling.join(', ')+'. ':'')+(!rising.length&&!falling.length?'Nothing we own is moving this round.':'');
  document.getElementById('pr-lede').textContent=l;
  const head=['Player','Now','Sell','Round','Net','Trend'];
  const tr=h('tr');head.forEach((c,i)=>tr.appendChild(h('th',i>0&&i<5?'n':null,c)));t.appendChild(tr);
  const ins=D.transfers.map(x=>x.in);
  const order=[...ownedNow.filter(id=>!D.outs.includes(id)),...D.outs,...ins];
  const f=n=>n==null?'-':f1(n);
  order.forEach(id=>{const p=P[id];const pr=D.prices[id];const r=h('tr');
    const nm=h('td');nm.appendChild(h('b',null,p.name));if(p.role!=='kept')nm.append(' ',roleTag(p));
    nm.appendChild(h('div','meta',p.team+' '+p.pos+(pr.bought!=null?' · bought '+f1(pr.bought):'')+' · season '+ch(pr.season)));r.appendChild(nm);
    r.appendChild(h('td','n',f(pr.now)));r.appendChild(h('td','n',f(pr.sell)));
    r.appendChild(h('td','n'+(pr.round>0?' up':pr.round<0?' dn':''),ch(pr.round)));
    const nt=h('td','n',k(pr.net));nt.title=(pr.share*100).toFixed(1)+'% of owners';r.appendChild(nt);
    const w=h('td');w.appendChild(word(pr.trend));r.appendChild(w);t.appendChild(r);});
  document.getElementById('pr-note').textContent='Prices in £m. Round is the price change since the last deadline; net are transfers in minus out in the same window. A player reads rising or falling when net transfers pass '+Math.round(S.pressure*100)+'% of his owners (and at least '+Math.round(S.minNet/1000)+'k managers), otherwise by this round\'s price change. FPL publishes no forecast, so this is a signal, not a prediction. Sell is what FPL gives back: half the rise, rounded down, all of a fall'+(S.source==='derived'?' (derived from the public transfer history; no login token was available)':'')+'.';
})();

// feedback state
const FB={};
function setFb(id,k,v){FB[id]=FB[id]||{};FB[id][k]=v;renderFb();}
function renderFb(){
  const lines=['FPL GW'+D.gw+' proposal feedback'];
  const g=document.getElementById('fb-general').value.trim();if(g)lines.push('- General: '+g);
  Object.keys(FB).forEach(id=>{const f=FB[id];const p=P[id];if(!f.r&&!f.n)return;
    const lab={agree:'agree',disagree:'disagree',question:'question'}[f.r]||'note';
    lines.push('- '+p.name+' ('+(p.role==='in'?'IN':p.role==='out'?'OUT':'KEPT')+'): '+lab+(f.n?': '+f.n:''));});
  const t=document.getElementById('fb-out');t.value=lines.length>1?lines.join('\n'):'';
  const n=lines.length-1;document.getElementById('fb-lede').textContent=n?(n+' reaction'+(n>1?'s':'')+' collected. Copy and paste into the research session.'):'Reactions from the cards collect here. Add anything general below, copy it, and paste it into the research session.';
}
document.getElementById('fb-general').addEventListener('input',renderFb);
document.getElementById('fb-copy').addEventListener('click',async()=>{
  const t=document.getElementById('fb-out');const st=document.getElementById('fb-status');
  if(!t.value){st.textContent='Nothing to copy yet';return;}
  try{await navigator.clipboard.writeText(t.value);st.textContent='Copied';}
  catch(e){t.removeAttribute('readonly');t.focus();t.select();let ok=false;try{ok=document.execCommand('copy');}catch(_){}st.textContent=ok?'Copied':'Selected: copy it by hand';}
});
(function(){const a=document.getElementById('fb-session');if(D.session)a.href=D.session;else a.style.display='none';})();

// one player card
function card(id){
  const p=P[id];const m=p.matchup;
  const d=h('details','pc '+p.role);d.id='card-'+id;
  const s=h('summary');
  const nm=h('div','sumname');const t=h('span','t',p.name);t.appendChild(roleTag(p));
  if(p.captain)t.appendChild(h('span','tag c','C')); if(p.vice)t.appendChild(h('span','tag c','V'));
  if(p.status!=='a')t.appendChild(chip(p.status==='d'?'warn':'fault',p.status==='d'?(p.chance+'%'):p.status.toUpperCase()));
  nm.appendChild(t);
  nm.appendChild(h('span','m',p.team+' '+p.pos+' · £'+p.price+'m · '+p.own+'% owned · '+p.total+' pts'+(m?' · GW'+D.gw+' '+oppTxt(m.opp,m.home):'')+(p.slot==='bench'?' · bench '+p.benchOrder:'')));
  s.appendChild(nm);
  const x=h('div','sumxp');x.appendChild(h('span','num',f1(p.dec.blended)));x.appendChild(blendTag());s.appendChild(x);
  s.appendChild(use('a-caret-down','glyph'));
  d.appendChild(s);
  const body=h('div','pcb');
  if(p.news){const nw=h('p','news');nw.appendChild(h('strong',null,'News. '));nw.append(p.news+(p.newsAdded?' (FPL, '+p.newsAdded+')':''));body.appendChild(nw);}
  // season numbers
  const R=h('dl','readout');
  const row=(l,v,dd)=>{const r=h('div');r.appendChild(h('dt',null,l));r.appendChild(h('dd',/^[\d.£m ·+-]+$/.test(v)?'num':'v',v));r.appendChild(h('dd','rn',dd||''));R.appendChild(r);};
  row('Points',String(p.total),p.ppg+' per game · form '+p.form);
  row('Minutes',String(p.minutes),p.starts+' starts of '+p.teamGames+' games');
  if(p.posN===1)row('Clean sheets',String(p.cs),p.bonus+' bonus');
  else row('Goals · assists',p.goals+' · '+p.assists,'xG '+f1(p.xg)+' · xA '+f1(p.xa));
  if(p.posN===1)row('Saves',String(p.saves),p.saves90.toFixed(1)+' per 90');
  else row('xGI per 90',p.xgi90.toFixed(2),'DC per 90 '+p.dc90.toFixed(1));
  row('Price','£'+p.price+'m',p.own+'% owned');
  row('Last season',p.lastSeason?String(p.lastSeason.pts):'-',p.lastSeason?(p.lastSeason.name+' · '+p.lastSeason.min+' min'):'no PL history');
  body.appendChild(R);
  // last five
  body.appendChild(h('h3',null,'Last '+p.last5.length+' matches'));
  if(p.last5.length){
    const W=400,Hh=150,L=8,R=8,T=18,B=40;const n=p.last5.length;const slot=(W-L-R)/n;const bw=Math.min(36,slot*0.55);
    const max=Math.max(10,Math.ceil(Math.max.apply(null,p.last5.map(r=>r.pts))/5)*5);
    const ys=v=>T+(Hh-T-B)*(1-Math.max(0,v)/max);
    const g=sv('svg',{viewBox:'0 0 '+W+' '+Hh,class:'chart',role:'img','aria-label':'Points in the last '+n+' matches'});
    sv('line',{x1:L,x2:W-R,y1:ys(0),y2:ys(0),class:'axis'},g);
    p.last5.forEach((r,i)=>{const cx=L+slot*(i+0.5);const grp=sv('g',{},g);
      const hgt=ys(0)-ys(r.pts);if(hgt>0)sv('rect',{x:cx-bw/2,y:ys(r.pts),width:bw,height:hgt,rx:1,fill:'var(--series-1)'},grp);
      sv('rect',{x:cx-slot/2,y:T-14,width:slot,height:Hh-T-B+14,fill:'transparent'},grp);
      txt(g,cx,ys(Math.max(0,r.pts))-9,String(r.pts),'lab','middle');
      txt(g,cx,Hh-B+12,'GW'+r.gw+' '+oppTxt(r.opp,r.home),'','middle');
      txt(g,cx,Hh-B+27,r.r+' '+r.gf+'-'+r.ga,'','middle');
      const bits=[];if(r.g)bits.push(r.g+' goal'+(r.g>1?'s':''));if(r.a)bits.push(r.a+' assist'+(r.a>1?'s':''));if(r.cs&&p.posN<=3&&r.min>=60)bits.push('clean sheet');if(r.bonus)bits.push(r.bonus+' bonus');
      bindTip(grp,[r.pts+' pts','GW'+r.gw+' '+(r.home?'home v ':'away at ')+r.opp+' · '+(r.r==='W'?'won':r.r==='L'?'lost':'drew')+' '+r.gf+'-'+r.ga,r.min+' min · xGI '+r.xgi.toFixed(2)+' · DC '+r.dc,bits.join(', ')||'no returns']);});
    const cb=h('div','chartbox');cb.appendChild(g);body.appendChild(cb);
  } else body.appendChild(h('p','cap','No matches this season.'));
  // next six
  body.appendChild(h('h3',null,'Next '+p.next.length+' fixtures'));
  const strip=h('div','strip');
  p.next.forEach(f=>{const c=h('div','f'+f.fdr);c.appendChild(h('small',null,'GW'+f.gw));c.append(oppTxt(f.opp,f.home));const cx=p.calc.per.find(q=>q.gw===f.gw);if(cx){c.appendChild(h('small',null,f1(cx.xp)+' calc'));}strip.appendChild(c);});
  body.appendChild(strip);
  // matchup
  if(m){
    body.appendChild(h('h3',null,'This week: '+(m.home?'home to ':'away at ')+m.oppName));
    const form=(arr,label)=>{const pp=h('p','form');pp.appendChild(h('strong',null,label+': '));if(!arr.length)pp.append('no results yet');arr.forEach(r=>{pp.appendChild(h('span','res '+r.r,r.r));pp.appendChild(h('span','sc',oppTxt(r.opp,r.home)+' '+r.gf+'-'+r.ga));});
      const gf=arr.reduce((s,r)=>s+r.gf,0),ga=arr.reduce((s,r)=>s+r.ga,0);if(arr.length)pp.append('(scored '+gf+', conceded '+ga+')');return pp;};
    body.appendChild(form(m.oppForm,m.opp+' last '+m.oppForm.length));
    body.appendChild(form(m.ownForm,p.team+' last '+m.ownForm.length));
    const hh=h('p','small');hh.appendChild(h('strong',null,'Head-to-head: '));
    if(m.h2h){hh.append(m.h2h.text+' ');if(m.h2h.url){const a=h('a',null,'source');a.href=m.h2h.url;a.target='_blank';a.rel='noopener';hh.appendChild(a);}}
    else if(m.metThisSeason.length)hh.append(m.metThisSeason.join(' · '));
    else hh.append('No meeting this season, and no sourced note.');
    if(m.playerVsOpp.length)hh.append(' · '+p.name+' v '+m.opp+' this season: '+m.playerVsOpp.join(', '));
    body.appendChild(hh);
  }
  // why
  body.appendChild(h('h3',null,p.role==='out'?'Why sell':'Why this player'));
  if(p.why.length){const ul=h('ul','why');p.why.forEach(w=>{const li=h('li',null,w.text+' ');if(w.url){const a=h('a','src',w.source||'source');a.href=w.url;a.target='_blank';a.rel='noopener';li.appendChild(a);}else if(w.source)li.appendChild(h('span','src',w.source));ul.appendChild(li);});body.appendChild(ul);}
  else body.appendChild(h('p','cap','No sourced takeaway for this player. The case rests on the numbers above.'));
  if(p.noteNews){const nn=h('p','small');nn.appendChild(h('strong',null,'News: '));nn.append(p.noteNews.text+' ');if(p.noteNews.url){const a=h('a',null,'source');a.href=p.noteNews.url;a.target='_blank';a.rel='noopener';nn.appendChild(a);}body.appendChild(nn);}
  // calculated
  const ch=h('h3',null,'Calculated points ');ch.appendChild(calcTag());body.appendChild(ch);
  const c0=p.calc.per[0];
  body.appendChild(h('p','small',f1(p.calc.gw)+' this gameweek, '+f1(p.calc.six)+' over the next '+D.horizon+'. Built from '+(p.posN===1?'clean-sheet odds and saves':'xG '+f1(p.xg)+' and xA '+f1(p.xa)+' this season (shrunk halfway to the average for the position)')+', the opponent\'s underlying defence and attack, and a '+Math.round(c0.ps*100)+'% chance of starting'+(p.availOverride&&p.availOverride[D.gw]!=null?' (set by the research run from the news, not the API flag)':'')+(c0.pcs!=null&&p.posN<=2?'; clean-sheet chance '+Math.round(c0.pcs*100)+'%':'')+'. Not a forecast.'));
  // the consensus and the crowd
  const bh=h('h3',null,'Consensus and the crowd ');bh.appendChild(blendTag());body.appendChild(bh);
  body.appendChild(consLine(p));
  // feedback
  const fb=h('div','fb');
  [['agree','Agree'],['disagree','Disagree'],['question','Question']].forEach(([k,l])=>{const bt=h('button','btn',l);bt.type='button';bt.setAttribute('aria-pressed','false');
    bt.addEventListener('click',()=>{const on=bt.getAttribute('aria-pressed')!=='true';fb.querySelectorAll('button').forEach(o=>o.setAttribute('aria-pressed','false'));bt.setAttribute('aria-pressed',on?'true':'false');setFb(id,'r',on?k:null);});fb.appendChild(bt);});
  const inp=h('input','field');inp.placeholder='Comment on '+p.name;inp.setAttribute('aria-label','Comment on '+p.name);inp.addEventListener('input',()=>setFb(id,'n',inp.value.trim()));fb.appendChild(inp);
  body.appendChild(fb);
  d.appendChild(body);
  return d;
}
(function(){
  const cards=document.getElementById('cards');
  const order=[...[1,2,3,4].flatMap(pos=>D.xi.filter(id=>P[id].posN===pos)),...D.bench];
  order.forEach(id=>cards.appendChild(card(id)));
  const sold=document.getElementById('sold');
  if(!D.outs.length){document.getElementById('sold-card').style.display='none';}
  D.outs.forEach(id=>sold.appendChild(card(id)));
})();

// method + table + footer
(function(){
  const m=document.getElementById('method');
  m.textContent='Per fixture: 2 points for starting, plus goals and assists from the player\'s xG and xA per 90 (shrunk halfway to the average for the position) scaled by how leaky the opponent is and home/away, plus clean-sheet points from a Poisson model of goals against (team xG against × opponent xG for), minus a goals-conceded penalty, plus defensive-contribution points from DC per 90 against the threshold, plus saves and a small bonus, minus a point for the chance of a booking (yellow cards per start this season; the ban that can follow is not priced). All multiplied by the chance of starting: minutes so far, times the FPL flag, unless the research run overrode it from the news. Team strengths are underlying xG, not results, shrunk halfway to the league average. "Keeping the squad" picks the best legal XI and captain of the current fifteen on the same numbers. The blend: blended = (1 - w) × calc + w × consensus for this gameweek, where the consensus is the mean of the expected points other sites publish for it (calc alone where none does); over six gameweeks only this week\'s part is blended. w starts fixed and, after six gameweeks with actual points, is set by which of the two predicted better: w = err_calc² / (err_calc² + err_consensus²), err the mean absolute error over the last six (scripts/gw-loop/calibrate.mjs).';
  const t=document.getElementById('tbl');
  const row=(cells,th)=>{const tr=h('tr');cells.forEach((c,i)=>tr.appendChild(h(th?'th':'td',i>2?'n':null,String(c))));t.appendChild(tr);};
  row(['Player','Status','GW'+D.gw,'Pts','Form','Min','xGI/90','Calc GW','Cons GW','Blend GW','Calc '+D.horizon,'Blend '+D.horizon],true);
  [...D.xi,...D.bench,...D.outs].forEach(id=>{const p=P[id];const m=p.matchup;row([p.name+' ('+p.team+' '+p.pos+')',p.role+(p.captain?' C':p.vice?' V':'')+(p.slot==='bench'?' bench':''),m?oppTxt(m.opp,m.home):'-',p.total,p.form,p.minutes,p.xgi90.toFixed(2),f1(p.calc.gw),p.dec.consensus!=null?f1(p.dec.consensus):'-',f1(p.dec.blended),f1(p.calc.six),f1(p.dec.blended_six)]);});
  const ft=document.getElementById('foot');ft.textContent='Decision log: docs/gw-decisions/'+D.season+'/gw'+D.gw+'.md';
  if(D.prUrl){ft.append(' · ');const a=h('a',null,'the PR');a.href=D.prUrl;a.target='_blank';a.rel='noopener';ft.appendChild(a);}
  ft.append(' · built by scripts/gw-loop/proposal-page.mjs · brand '+D.brand.replace('vongohren/brand@','').slice(0,7));
  renderFb();
})();
</script>
</body>
</html>
`;

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

const out = opt("out", path.join(os.tmpdir(), `fpl-gw${GW}-proposal.html`));
fs.writeFileSync(out, html);

// The decision block goes back into the community doc: every player the page
// computed (ours, the sold, everyone the doc has), so calibrate.mjs can score both.
if (community) {
  for (const [k, d] of Object.entries(dec)) {
    const e = el[k];
    cp[k] ||= { name: e.web_name, team: teamShort[e.team], pos: POS[e.element_type], crowd: null, consensus: null, stances: [], decision: null, actual: null };
    cp[k].decision = d;
  }
  writeJson(communityPath, community);
  console.error(`decision for ${Object.keys(dec).length} players written to ${communityPath} (w ${W}, ${weight.method})`);
  // A failed put must not cost the research run its page: warn and keep going.
  if (community.test && !opt("doc-id")) DOC_ID = `test-gw${GW}`;
  if (PUT && community.test && DOC_ID === `gw${GW}`) console.error(`warn: ${communityPath} is a test doc, not putting it as ${DOC_ID}`);
  else if (PUT) {
    try {
      console.error(`put ${putDoc(DOC_ID, communityPath)}  (${PROJECT}/${COLLECTION}/${DOC_ID})`);
    } catch (e) {
      console.error(`warn: community doc not put on huddle, the page goes on: ${e.message}`);
    }
  }
} else console.error(`${communityNote}: the page shows calc only, nothing written back`);
if (!PUBLISH) {
  console.log(out);
  process.exit(0);
}
const r = spawnSync("artifact", ["publish", out, "--name", `fpl-gw${GW}-proposal`, "--title", `FPL GW${GW} proposal`], { encoding: "utf8" });
if (r.status !== 0) {
  console.error(r.stderr || r.stdout);
  process.exit(1);
}
const url = ((r.stdout || "").match(/https?:\/\/\S+/) || [])[0];
console.log(url || (r.stdout || "").trim());
