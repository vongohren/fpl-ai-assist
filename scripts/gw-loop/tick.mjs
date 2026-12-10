#!/usr/bin/env node
// =============================================================================
// gw-loop tick — the DETERMINISTIC clock behind the FPL gameweek cycle.
//
// Runs hourly (jobctl job `fpl-gw-loop`). Costs no LLM. Reads the public FPL
// API, decides which PHASE each gameweek is in, and wakes an agent only at the
// three moments where judgement is needed:
//
//   FORWARD    T-72h before the next deadline .... research + proposal   (agent)
//   WAITING    proposal exists, deadline coming .. watches the team, one buzz (this)
//   REFRESH    research ran before GW N-1 was ...... re-research on GW N-1's
//              finalised; its post-mortem lands     learnings              (agent)
//   LOCK       deadline passed ..................... record what was done  (agent)
//   BACKWARD   FPL finalised the gameweek ......... outcome + learnings    (agent)
//
// The forward run reads the backward run's learnings, so the loop is one
// continuous cycle: post-mortem(N-1) -> research(N) -> wait -> lock(N) ->
// post-mortem(N) -> research(N+1) ...
//
// A short turnaround breaks that order: GW13 (a midweek round) opened its 72h
// window while six GW12 games were still to play, so research(N) ran with no
// GW N-1 learnings. It still runs early (the proposal is useful at once), but
// the gameweek is marked for a REFRESH: the tick keeps watching GW N-1 and
// spawns one more research run the moment its post-mortem PR opens or lands on
// main, or at T-REFRESH_FALLBACK_H if it never does, so the proposal Snorre acts
// on has always read the week before it. The refreshed proposals/gw<N>.json
// carries `refreshed_at`; the tick then sends one "proposal" buzz (changed or
// confirmed).
//
// WHAT IT NEVER DOES: transfers, captaincy or chip changes. The proposal is a
// document; Snorre acts in the FPL app; this script watches the team via the
// authenticated my-team endpoint and reports whether what he did matches.
// Flipping that later is a change to briefs/research.md, not to this file.
//
// THE FINALISATION GATE (backward) is inherited from the GW3 one-shot gate:
// events[N].finished AND events[N].data_checked, both from a cache-busted
// bootstrap-static (the CDN serves stale copies), plus a conditional veto: a
// 0-minute starter with empty automatic_subs means autosubs have not run.
// fixture-level finished_provisional means nothing. The MCP server's own
// bootstrap cache is 24h, which is why GW4's post-mortem saw is_finished=false
// while the live API said true; this script never goes through the MCP.
//
// LATCHES. Every spawn is recorded in state BEFORE the spawn fires, so a crash
// mid-dispatch costs one wake-up, never a loop. Re-spawns are bounded.
//
// HUDDLE. Each gameweek is item gw<N> in the season's huddle project
// (season-26-27 for 2026-27; FPL_LOOP_PROJECT overrides, empty turns it off).
// The tick creates the item when it spawns the research run (state proposed),
// moves it back to working when the deadline passes with Snorre's ask still
// open, and to resolved when the Outcome lands on main. The sessions do the
// rest (attach --item gw<N>, working, needs_human with the ask, reports). Every
// arcforge call is best-effort: a huddle that cannot be reached is logged and
// never stops a spawn or a buzz. Buzzes click through to the item or the
// visual on huddle, not to a bare artifact.
//
// State: /workspace/.spawn/fpl-gw-loop/ (durable across respawn, not in git).
//   state.json          phases per gameweek
//   events.jsonl        one line per decision the tick took
//   briefs/gw<N>-<phase>.md   the rendered brief an agent was told to read
//   snapshots/gw<N>-team.json  my-team at proposal time (the "pending" baseline)
//   proposals/gw<N>.json       written by the research AGENT, read by this tick
//   locks/gw<N>.json           picks vs proposal, written here after the deadline
//   community/gw<N>*.json      the research run's community data (community.mjs)
//   reports/gw<N>-<phase>.md   each phase's report, as filed to the huddle item
//                              (phases: research, refresh, lock, postmortem)
//
//   tick.mjs [--dry-run] [--status]
// =============================================================================
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";

const REPO = process.env.FPL_LOOP_REPO || "/workspace/fpl-ai-assist";
const STATE_DIR = process.env.FPL_LOOP_STATE || "/workspace/.spawn/fpl-gw-loop";
const SECRETS = path.join(process.env.HOME || "/home/node", ".fpl", "secrets.env");
const NTFY = process.env.FPL_LOOP_NTFY || "/workspace/it-management/deployments/ntfy/ntfy-send";
const ACP = process.env.FPL_LOOP_ACP || "/usr/local/bin/acp";
const ARCFORGE = process.env.FPL_LOOP_ARCFORGE || "/usr/local/bin/arcforge";
// Briefs live next to this file, so a tick run from any checkout renders its own.
const BRIEFS = process.env.FPL_LOOP_BRIEFS || path.join(import.meta.dirname, "briefs");
const API = "https://fantasy.premierleague.com/api";

const RESEARCH_LEAD_H = Number(process.env.FPL_LOOP_LEAD_H || 72);
// ONE buzz per gameweek, on the first tick inside this many hours of the
// deadline, whatever the team looks like. It replaced the T-48/24/6/2h "ingen
// endringer sett" ladder on 2026-09-17: four buzzes that said nothing new.
const DEADLINE_BUZZ_H = Number(process.env.FPL_LOOP_DEADLINE_BUZZ_H || 10);
// Where a buzz lands the human when there is no conversation to point at yet:
// the console itself, where a new one is one tap away.
const CONSOLE = (process.env.ACP_CONSOLE_URL || "https://acp.go.vongohren.me").replace(/\/$/, "");
// Where outcome-page.mjs publishes (artifact shelf, this box's owner slug).
const ARTIFACTS = (process.env.FPL_LOOP_ARTIFACTS || "https://artifacts.go.vongohren.me/life").replace(/\/$/, "");
// The shelf owner in a visual ref (life/fpl-gw10-proposal) is the last part of that URL.
const SHELF_OWNER = ARTIFACTS.split("/").pop();
// The huddle project, set in main() once the season is known: season-26-27.
let PROJECT = process.env.FPL_LOOP_PROJECT;
const RESPAWN_AFTER_H = 6; // an agent that has not produced in this long is presumed dead
// The refresh: run at the latest this many hours before the deadline even if
// GW N-1's post-mortem never came, never inside REFRESH_MIN_H (too late to act
// on), and a refresh agent is presumed dead after REFRESH_RESPAWN_H (shorter than
// research: it runs close to the deadline).
const REFRESH_FALLBACK_H = Number(process.env.FPL_LOOP_REFRESH_FALLBACK_H || 12);
const REFRESH_MIN_H = Number(process.env.FPL_LOOP_REFRESH_MIN_H || 3);
const REFRESH_RESPAWN_H = 3;
const MAX_ATTEMPTS = 3;

const DRY = process.argv.includes("--dry-run");
const STATUS_ONLY = process.argv.includes("--status");

for (const d of ["", "briefs", "snapshots", "proposals", "locks", "community", "reports"]) {
  fs.mkdirSync(path.join(STATE_DIR, d), { recursive: true });
}

// ----------------------------------------------------------------------------- io
const nowIso = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
function log(gw, event, detail = "") {
  const line = JSON.stringify({ ts: nowIso(), gw, event, detail });
  fs.appendFileSync(path.join(STATE_DIR, "events.jsonl"), line + "\n");
  if (DRY || STATUS_ONLY) console.log(line);
}
const statePath = path.join(STATE_DIR, "state.json");
function loadState() {
  try {
    return JSON.parse(fs.readFileSync(statePath, "utf8"));
  } catch {
    return { forward: {}, postmortem: {}, auth: {} };
  }
}
function saveState(s) {
  if (DRY) return;
  const tmp = statePath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, statePath);
}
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
    /* no secrets file: public endpoints still work */
  }
  return out;
}
const secrets = readSecrets();
const ENTRY = process.env.FPL_MANAGER_ID || secrets.FPL_MANAGER_ID;
const XAUTH = process.env.FPL_X_API_AUTH || secrets.FPL_X_API_AUTH;

// Cache-busted: the FPL CDN happily serves a pre-finalisation copy otherwise.
async function fetchJson(endpoint, { auth = false } = {}) {
  const url = `${API}/${endpoint}?_cb=${Date.now()}${process.pid}`;
  const headers = {
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
    "User-Agent": "FPL-MCP-Server/1.0 (+https://fantasy.premierleague.com)",
    Origin: "https://fantasy.premierleague.com",
    Referer: "https://fantasy.premierleague.com/",
    "x-requested-with": "XMLHttpRequest",
  };
  if (auth) {
    if (!XAUTH) return { status: 401, body: null };
    headers["X-Api-Authorization"] = XAUTH;
  }
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(25000) });
  if (!res.ok) return { status: res.status, body: null };
  return { status: res.status, body: await res.json() };
}

// What reaches the phone. Snorre, 2026-11-04: only "the proposal is ready", opened
// in huddle; the rest of the cycle (research started, team changed, the T-10h
// reminder, locked, finished, post-mortem ready) is followed on the huddle item,
// not buzzed. `alarm` = the loop is broken and only a human can fix it (dead
// login, an agent stuck three times); it never fires in a week that works.
// Skipped buzzes are logged as `ntfy-skipped`, so events.jsonl still shows them.
const NTFY_KINDS = new Set((process.env.FPL_LOOP_NTFY_KINDS ?? "proposal,alarm").split(",").map((k) => k.trim()).filter(Boolean));

function ntfy({ kind, title, prio = "default", click, msg }) {
  if (!NTFY_KINDS.has(kind)) {
    const m = title.match(/GW(\d+)/);
    return log(m ? Number(m[1]) : null, "ntfy-skipped", `${kind}: ${title}`);
  }
  if (DRY) return console.log(`DRY ntfy [${prio}] ${title}: ${msg} ${click || ""}`);
  const args = ["-t", title, "-p", prio, "-T", "soccer"];
  if (click) args.push("-c", click);
  args.push("--", msg);
  spawnSync(NTFY, args, { stdio: "ignore" }); // best-effort by contract, always exits 0
}

// The research and refresh sessions stay attached until the deadline, and Snorre may
// answer "execute" there. Auto mode's classifier blocks make_transfers as a destructive
// account action (GW7, GW13, GW15), so those two run in bypassPermissions: the brief
// is the gate (execute only on his explicit word), not the classifier. Snorre, 2026-12-10.
// `acp spawn` has no mode flag, so the mode is set on the conversation right after.
const EXEC_MODE = process.env.FPL_LOOP_EXEC_MODE ?? "bypassPermissions";

function acpSpawn(title, prompt, { mode } = {}) {
  if (DRY) {
    console.log(`DRY acp spawn --title "${title}"${mode ? ` (mode ${mode})` : ""}: ${prompt}`);
    return "dry";
  }
  const r = spawnSync(
    ACP,
    ["spawn", "--cwd", REPO, "--background", "--no-callback", "--title", title, prompt],
    { encoding: "utf8" }
  );
  if (r.status !== 0) throw new Error(`acp spawn failed: ${r.stderr || r.stdout}`);
  // acp prints "conversation: c576"; a human needs the link, not the id.
  const id = ((r.stdout || "").match(/conversation:\s*(\S+)/) || [])[1];
  if (!id) return (r.stdout || "").trim().split("\n")[0];
  if (mode) {
    const c = spawnSync(ACP, ["config", id, "mode", mode], { encoding: "utf8" });
    // Best effort: a session left in auto mode still proposes; only execution is blocked.
    log(null, c.status === 0 ? "acp-mode" : "acp-mode-failed", `${id} ${mode}${c.status === 0 ? "" : `: ${(c.stderr || c.stdout || "").trim()}`}`);
  }
  const link = spawnSync(ACP, ["link", id], { encoding: "utf8" });
  return link.status === 0 && link.stdout.trim() ? link.stdout.trim() : id;
}

// The URL behind a buzz's click: the GW's analysis conversation when there is
// one (fw.conversation is already the link from acpSpawn; older state or a
// failed `acp link` leaves a bare id, resolved here), else the console root.
function convLink(conv) {
  if (!conv || conv === "dry") return CONSOLE + "/";
  if (/^https?:\/\//.test(conv)) return conv;
  const r = spawnSync(ACP, ["link", conv], { encoding: "utf8" });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : CONSOLE + "/";
}

// ----------------------------------------------------------------------------- huddle
// `arcforge project <args> --project <PROJECT>`, run from the repo. Reads run
// in a dry run too (they change nothing); writes are printed instead.
function huddle(args, { write = false } = {}) {
  if (!PROJECT) return { status: null, out: "" };
  const full = ["project", ...args, "--project", PROJECT];
  if (write && DRY) {
    console.log(`DRY arcforge ${full.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}`);
    return { status: 0, out: "" };
  }
  const r = spawnSync(ARCFORGE, full, { cwd: REPO, encoding: "utf8", timeout: 30000 });
  return { status: r.status, out: (r.stdout || "").trim(), err: (r.stderr || r.error?.message || "").trim() };
}
// A human URL on huddle (`arcforge project link ...`), or null when the thing
// is not there (exit 3) or huddle cannot be reached.
function huddleLink(...what) {
  const r = huddle(["link", ...what]);
  return r.status === 0 && r.out ? r.out.split("\n").pop() : null;
}
// The item's state; null = no such item, undefined = huddle did not answer.
function itemState(gw) {
  const r = huddle(["item", "ls", "--json"]);
  if (r.status !== 0) return undefined;
  try {
    return JSON.parse(r.out).find((i) => i.slug === `gw${gw}`)?.state ?? null;
  } catch {
    return undefined;
  }
}
// Idempotent: adds gw<N> only when huddle says it is not there.
function ensureItem(gw, deadline) {
  if (!PROJECT) return;
  const st = itemState(gw);
  if (st === undefined) return log(gw, "huddle-failed", "item ls");
  if (st !== null) return;
  const r = huddle(["item", "add", `gw${gw}`, "--title", `GW${gw}`, "--body", `Gameweek ${gw}, frist ${fmtOslo(deadline)}. Research-kjøringen fyller inn forslaget her.`], { write: true });
  log(gw, r.status === 0 ? "item-added" : "huddle-failed", r.status === 0 ? `gw${gw}` : `item add: ${r.err}`);
}
function moveItem(gw, to, reason) {
  const r = huddle(["item", "move", `gw${gw}`, to, "--reason", reason], { write: true });
  log(gw, r.status === 0 ? "item-moved" : "huddle-failed", r.status === 0 ? to : `item move ${to}: ${r.err}`);
  return r.status === 0;
}
// Where a buzz about this gameweek lands: the item, else the project, else
// `fallback` (a conversation or the console root).
function itemUrl(gw, fallback = CONSOLE + "/") {
  return huddleLink("item", `gw${gw}`) || huddleLink() || fallback;
}
// A page linked to the project (visual add by the session), else the item.
function visualUrl(gw, kind, fallback) {
  return huddleLink("visual", `${SHELF_OWNER}/fpl-gw${gw}-${kind}`) || huddleLink("item", `gw${gw}`) || fallback;
}

function renderBrief(name, vars) {
  let t = fs.readFileSync(path.join(BRIEFS, `${name}.md`), "utf8");
  for (const [k, v] of Object.entries(vars)) t = t.replaceAll(`{{${k}}}`, String(v));
  const out = path.join(STATE_DIR, "briefs", `gw${vars.GW}-${name}.md`);
  if (!DRY) fs.writeFileSync(out, t);
  return out;
}

// Did gw<N>'s research run before GW N-1's post-mortem landed? Derived from
// state, not latched, so a gameweek proposed before this rule existed is
// covered too: in the normal order research waits for postmortem[N-1].done, so
// done is older than spawned_at and nothing is due.
function refreshDue(state, fw, gw) {
  if (gw <= 1 || !fw?.spawned_at) return false;
  // The T-24h case with GW N-1's outcome PR already open: that research read
  // the Learnings off the branch (its PREV_NOTE says so), so there is nothing
  // newer to refresh on.
  if (fw.prev_read_from_pr) return false;
  const done = state.postmortem[gw - 1]?.done;
  return !done || new Date(done) > new Date(fw.spawned_at);
}
// When the fallback refresh fires, as an ISO time.
const fallbackAt = (deadline) => new Date(new Date(deadline).getTime() - REFRESH_FALLBACK_H * 36e5).toISOString();

// Is the Outcome of gw<N>.md filled in on origin/main? Reads the remote ref,
// never the working tree, so it does not care what the shared clone is doing.
function outcomeOnMain(season, gw) {
  try {
    execFileSync("git", ["-C", REPO, "fetch", "-q", "origin"], { stdio: "ignore", timeout: 60000 });
  } catch {
    /* offline: fall through to whatever origin/main we have */
  }
  const file = `docs/gw-decisions/${season}/gw${gw}.md`;
  let text;
  try {
    text = execFileSync("git", ["-C", REPO, "show", `origin/main:${file}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return { exists: false, filled: false };
  }
  // "**Actual points: 75**" or "**Actual points:** 75" both count; the empty
  // template has "**Actual points:**" followed by a newline.
  const outcome = text.split(/^## Outcome/m)[1] || "";
  const filled = /\*\*Actual points:\*?\*?\s*\d/i.test(outcome);
  return { exists: true, filled };
}

function openPrForBranch(branch) {
  try {
    const out = execFileSync("gh", ["pr", "list", "--repo", ghRepo(), "--head", branch, "--state", "open", "--json", "url", "-q", ".[0].url"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 30000,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}
let _ghRepo;
function ghRepo() {
  if (_ghRepo) return _ghRepo;
  const url = execFileSync("git", ["-C", REPO, "remote", "get-url", "origin"], { encoding: "utf8" }).trim();
  const m = url.match(/github\.com[:/]([^/]+\/[^/.]+)/);
  _ghRepo = m ? m[1] : "vongohren/fpl-ai-assist";
  return _ghRepo;
}

// ----------------------------------------------------------------------------- team compare
function teamShape(myTeam) {
  const picks = myTeam.picks || [];
  return {
    squad: picks.map((p) => p.element).sort((a, b) => a - b),
    xi: picks.filter((p) => p.position <= 11).map((p) => p.element).sort((a, b) => a - b),
    bench: picks.filter((p) => p.position > 11).sort((a, b) => a.position - b.position).map((p) => p.element),
    captain: picks.find((p) => p.is_captain)?.element ?? null,
    vice: picks.find((p) => p.is_vice_captain)?.element ?? null,
    transfers_made: myTeam.transfers?.made ?? 0,
    active_chip: (myTeam.chips || []).find((c) => c.status_for_entry === "active")?.name ?? null,
  };
}
const sameSet = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// pending | matched | partial | diverged, plus the reasons, so the nudge can say
// exactly which half of the proposal is still open.
function compareToProposal(current, baseline, proposal) {
  const untouched =
    sameSet(current.squad, baseline.squad) &&
    sameSet(current.xi, baseline.xi) &&
    current.captain === baseline.captain &&
    current.vice === baseline.vice &&
    current.transfers_made === 0 &&
    !current.active_chip;
  const checks = {};
  const squad = new Set(current.squad);
  const ins = (proposal.transfers || []).map((t) => t.in).filter(Boolean);
  const outs = (proposal.transfers || []).map((t) => t.out).filter(Boolean);
  checks.transfers = ins.every((id) => squad.has(id)) && outs.every((id) => !squad.has(id));
  checks.captain = proposal.captain == null || current.captain === proposal.captain;
  checks.vice = proposal.vice == null || current.vice === proposal.vice;
  checks.xi = !proposal.xi?.length || sameSet(current.xi, [...proposal.xi].sort((a, b) => a - b));
  checks.chip = (proposal.chip || null) === (current.active_chip || null);
  const ok = Object.values(checks).filter(Boolean).length;
  const total = Object.keys(checks).length;
  const noTransfersProposed = ins.length === 0 && outs.length === 0;
  let status;
  if (ok === total) status = noTransfersProposed && untouched ? "matched-by-default" : "matched";
  else if (untouched) status = "pending";
  else if (ok === 0) status = "diverged";
  else status = "partial";
  return { status, checks, ok, total };
}

// ----------------------------------------------------------------------------- main
async function main() {
  const state = loadState();
  const boot = (await fetchJson("bootstrap-static/")).body;
  if (!boot) return log(null, "fetch-failed", "bootstrap-static");

  const events = boot.events;
  const firstYear = new Date(events[0].deadline_time).getUTCFullYear();
  const season = `${firstYear}-${String((firstYear + 1) % 100).padStart(2, "0")}`;
  PROJECT ??= `season-${String(firstYear % 100).padStart(2, "0")}-${String((firstYear + 1) % 100).padStart(2, "0")}`;
  const next = events.find((e) => e.is_next) || null;
  const current = events.find((e) => e.is_current) || null;
  const now = Date.now();
  const hoursTo = (e) => (new Date(e.deadline_time).getTime() - now) / 36e5;
  const teams = Object.fromEntries(boot.teams.map((t) => [t.id, t.short_name]));
  const players = Object.fromEntries(boot.elements.map((p) => [p.id, p.web_name]));

  if (STATUS_ONLY) {
    const nfw = next ? state.forward[next.id] : null;
    const refresh = next && refreshDue(state, nfw, next.id) ? { due: true, waits_for: `gw${next.id - 1} post-mortem (PR open or on main)`, fallback_at: fallbackAt(next.deadline_time), ...(nfw.refresh || {}) } : { due: false, ...(nfw?.refresh || {}) };
    console.log(JSON.stringify({ season, project: PROJECT || null, current: current?.id, next: next?.id, hours_to_next: next ? +hoursTo(next).toFixed(1) : null, refresh, state }, null, 2));
    return;
  }

  // ========================================================================= BACKWARD
  // Every finished+checked gameweek of this season whose Outcome is not yet on
  // main gets one post-mortem agent. Bounded to the two most recent so a fresh
  // install mid-season does not fan out over the whole history.
  const finished = events.filter((e) => e.finished && e.data_checked).slice(-2);
  for (const ev of finished) {
    const gw = ev.id;
    const pm = (state.postmortem[gw] ||= { attempts: 0 });
    if (pm.done) continue;

    const doc = outcomeOnMain(season, gw);
    if (doc.filled) {
      pm.done = nowIso();
      log(gw, "postmortem-landed", "Outcome filled on origin/main");
      // The gameweek is over. The post-mortem's report (outcome: done) has
      // normally moved the item to ready_for_review. The flow allows resolved
      // from every non-terminal state except working (proposed, idle,
      // needs_human, failed and ready_for_review all list it), so only an item
      // still in working (no report filed) goes through ready_for_review first,
      // with the reason saying why.
      const st = itemState(gw);
      if (st === "working") moveItem(gw, "ready_for_review", "Outcome er på main, uten rapport fra post-mortem");
      if (st && st !== "resolved" && st !== "cancelled") moveItem(gw, "resolved", "post-mortem er på main");
      continue;
    }
    const prUrl = openPrForBranch(`gw${gw}-outcome`);
    if (prUrl) {
      log(gw, "postmortem-pr-open", prUrl);
      // The page is the deliverable (briefs/postmortem.md step 6); the phone
      // gets its link ONCE, the first tick that sees the PR. The slug is fixed
      // by outcome-page.mjs, so the URL is known without asking the agent.
      if (!pm.page_buzzed) {
        pm.page_buzzed = nowIso();
        ntfy({ kind: "status", title: `FPL GW${gw}: post-mortem klar`, click: visualUrl(gw, "outcome", `${ARTIFACTS}/fpl-gw${gw}-outcome`), msg: `${pm.points != null ? `${pm.points} poeng (snitt ${pm.avg}). ` : ""}Trykk for siden. PR: ${prUrl}` });
      }
      continue;
    }
    if (pm.spawned_at && (now - new Date(pm.spawned_at).getTime()) / 36e5 < RESPAWN_AFTER_H) continue;
    if (pm.attempts >= MAX_ATTEMPTS) {
      if (!pm.alerted) {
        pm.alerted = nowIso();
        ntfy({ kind: "alarm", title: `FPL GW${gw}: post-mortem sitter fast`, prio: "high", click: itemUrl(gw), msg: `${MAX_ATTEMPTS} forsøk uten PR. Sjekk acp list / events.jsonl i ${STATE_DIR}.` });
      }
      continue;
    }

    // Autosub veto: a 0-minute starter with automatic_subs == [] means the
    // finalisation pass has not actually run yet, whatever the flags say.
    const picks = (await fetchJson(`entry/${ENTRY}/event/${gw}/picks/`)).body;
    const live = (await fetchJson(`event/${gw}/live/`)).body;
    if (!picks || !live) {
      log(gw, "fetch-failed", "picks-or-live");
      continue;
    }
    const mins = Object.fromEntries(live.elements.map((e) => [e.id, e.stats.minutes]));
    const zeroStarters = picks.picks.filter((p) => p.position <= 11 && (mins[p.element] ?? 0) === 0);
    if (zeroStarters.length && !(picks.automatic_subs || []).length) {
      log(gw, "autosubs-pending", zeroStarters.map((p) => players[p.element]).join(","));
      continue;
    }

    const brief = renderBrief("postmortem", {
      GW: gw,
      SEASON: season,
      PROJECT,
      REPO,
      ENTRY,
      AVG: ev.average_entry_score,
      HIGHEST: ev.highest_score,
      MOST_CAPTAINED: players[ev.most_captained] || ev.most_captained,
      OUR_POINTS: picks.entry_history?.points,
      OUR_RANK: picks.entry_history?.overall_rank,
      DOC_EXISTS: doc.exists ? "exists" : "DOES NOT EXIST (write it retro-style, like 2026-27/gw2.md)",
    });
    pm.attempts += 1;
    pm.spawned_at = nowIso();
    pm.points = picks.entry_history?.points;
    pm.avg = ev.average_entry_score;
    saveState(state); // latch BEFORE dispatch
    ensureItem(gw, ev.deadline_time); // the session attaches with --item gw<N>
    const conv = acpSpawn(`FPL GW${gw} post-mortem`, `FPL GW${gw} is finalised. Read ${brief} and follow it exactly.`);
    pm.conversation = conv;
    log(gw, "postmortem-spawned", conv);
    ntfy({ kind: "status", title: `FPL GW${gw} ferdig: ${picks.entry_history?.points} poeng (snitt ${ev.average_entry_score})`, click: itemUrl(gw, convLink(conv)), msg: `Post-mortem er i gang. ${conv}` });
  }

  // ========================================================================= LOCK
  // The deadline for `current` has passed. If we proposed something for it,
  // record what was actually done, once, from the now-public picks endpoint.
  if (current) {
    const fw = state.forward[current.id];
    if (fw && fw.phase !== "locked" && fw.phase !== "idle" && hoursTo(current) < 0) {
      const picks = (await fetchJson(`entry/${ENTRY}/event/${current.id}/picks/`)).body;
      if (picks?.picks?.length) {
        const proposalPath = path.join(STATE_DIR, "proposals", `gw${current.id}.json`);
        const proposal = fs.existsSync(proposalPath) ? JSON.parse(fs.readFileSync(proposalPath, "utf8")) : null;
        const actual = teamShape({ picks: picks.picks, transfers: { made: picks.entry_history?.event_transfers ?? 0 }, chips: picks.active_chip ? [{ name: picks.active_chip, status_for_entry: "active" }] : [] });
        const baseline = fw.baseline || actual;
        const cmp = proposal ? compareToProposal(actual, baseline, proposal) : { status: "no-proposal" };
        const lock = {
          gw: current.id,
          locked_at: nowIso(),
          deadline: current.deadline_time,
          proposal,
          actual: { ...actual, names: { captain: players[actual.captain], vice: players[actual.vice], xi: actual.xi.map((i) => players[i]), bench: actual.bench.map((i) => players[i]) } },
          transfers_cost: picks.entry_history?.event_transfers_cost ?? 0,
          active_chip: picks.active_chip,
          comparison: cmp,
        };
        if (!DRY) fs.writeFileSync(path.join(STATE_DIR, "locks", `gw${current.id}.json`), JSON.stringify(lock, null, 2));
        const brief = renderBrief("lock", { GW: current.id, SEASON: season, PROJECT, REPO, ENTRY, LOCK_JSON: path.join(STATE_DIR, "locks", `gw${current.id}.json`), STATUS: cmp.status, PROPOSAL_PR: proposal?.pr_url || "(none)" });
        fw.phase = "locked";
        fw.locked_at = nowIso();
        fw.lock_status = cmp.status;
        saveState(state);
        // Snorre's ask can no longer be answered in the app: the item goes back
        // to working for the lock run, whatever he did is the answer.
        ensureItem(current.id, current.deadline_time);
        if (itemState(current.id) === "needs_human") moveItem(current.id, "working", `fristen har gått (${cmp.status}); det som ble gjort i appen er svaret`);
        const conv = acpSpawn(`FPL GW${current.id} lock`, `The GW${current.id} deadline has passed. Read ${brief} and follow it exactly.`);
        fw.lock_conversation = conv;
        log(current.id, "lock-spawned", `${cmp.status} ${conv}`);
        ntfy({ kind: "status", title: `FPL GW${current.id} låst: ${cmp.status}`, click: itemUrl(current.id, convLink(conv)), msg: `C: ${players[actual.captain]}, ${actual.transfers_made} bytte(r)${lock.transfers_cost ? ` (-${lock.transfers_cost})` : ""}${picks.active_chip ? `, chip ${picks.active_chip}` : ""}. Beslutningen logges nå.` });
      } else {
        log(current.id, "lock-waiting", "picks not public yet");
      }
    }
  }

  // ========================================================================= FORWARD
  if (!next) {
    log(null, "season-over", "no is_next event");
    saveState(state);
    return;
  }
  const gw = next.id;
  const T = hoursTo(next);
  const fw = (state.forward[gw] ||= { phase: "idle", attempts: 0 });

  if (T > RESEARCH_LEAD_H) {
    log(gw, "idle", `T-${T.toFixed(1)}h`);
    saveState(state);
    return;
  }

  deadlineBuzz(fw, gw, T, next);

  if (fw.phase === "idle") {
    // Forward reads backward: do not research GW N on top of an unwritten GW N-1.
    const prevPm = state.postmortem[gw - 1];
    const prevEvent = events.find((e) => e.id === gw - 1);
    const prevPending = prevEvent && prevEvent.finished && !(prevPm?.done);
    // GW N-1 not finalised yet (a short turnaround): research runs now and the
    // refresh follows. Said in the brief, so the doc and the ask say it too.
    const prevInPlay = prevEvent && !prevEvent.finished;
    // Inside T-24h with GW N-1's post-mortem written but unmerged: read it off
    // the branch now instead of refreshing a few hours later.
    const prevPrNow = prevPending ? openPrForBranch(`gw${gw - 1}-outcome`) : null;
    if (prevPending && T > 24) {
      log(gw, "waiting-postmortem", `gw${gw - 1} outcome not on main yet, T-${T.toFixed(1)}h`);
      // The post-mortem buzz is no longer sent, so an outcome PR left unmerged
      // would hold the proposal to T-24h unseen. Only a merge unblocks it: say so
      // ONCE per gameweek, and only when the PR is there to merge (no PR is the
      // post-mortem's own alarm).
      const prevPr = !fw.held_buzzed && openPrForBranch(`gw${gw - 1}-outcome`);
      if (prevPr) {
        fw.held_buzzed = nowIso();
        ntfy({ kind: "alarm", title: `FPL GW${gw}: forslaget venter på GW${gw - 1}`, prio: "high", click: prevPr, msg: `Outcome-PR-en for GW${gw - 1} er ikke merget. Research for GW${gw} starter når den er det, ellers ved T-24h. Trykk for PR-en.` });
      }
      saveState(state);
      return;
    }
    const team = await fetchJson(`my-team/${ENTRY}/`, { auth: true });
    if (team.status === 401 || team.status === 403) {
      authAlert(state, gw, T);
      saveState(state);
      return;
    }
    if (!team.body) {
      log(gw, "fetch-failed", `my-team ${team.status}`);
      saveState(state);
      return;
    }
    authOk(state);
    const baseline = teamShape(team.body);
    if (!DRY) fs.writeFileSync(path.join(STATE_DIR, "snapshots", `gw${gw}-team.json`), JSON.stringify({ taken_at: nowIso(), ...baseline, raw: team.body }, null, 2));
    const brief = renderBrief("research", {
      GW: gw,
      SEASON: season,
      PROJECT,
      REPO,
      ENTRY,
      DEADLINE: next.deadline_time,
      HOURS_LEFT: T.toFixed(0),
      PROPOSAL_JSON: path.join(STATE_DIR, "proposals", `gw${gw}.json`),
      PREV_NOTE: prevPrNow
        ? `GW${gw - 1}'s post-mortem is written but not merged (${prevPrNow}), and the deadline is inside 24h, so we are not waiting for the merge. Read it from the branch: \`git -C ${REPO} fetch -q origin && git -C ${REPO} show origin/gw${gw - 1}-outcome:docs/gw-decisions/${season}/gw${gw - 1}.md\`. Its Learnings and Adjustments are the constraints for this week, as if it were on main.`
        : prevInPlay || prevPending
        ? `**GW${gw - 1} is ${prevInPlay ? "still being played (FPL has not finalised it)" : "finalised but its Outcome is NOT on main yet (deadline is inside 24h, so we are not waiting)"}: there are no GW${gw - 1} Learnings to read.** Use the last written Adjustments (GW${gw - 2}'s) and GW${gw - 1}'s forward notes (its hedging check, chip notes), and say so at the top of the doc. **This is the first research of two.** The tick runs a REFRESH by itself when GW${gw - 1}'s post-mortem PR opens or lands on main, at the latest ${fmtOslo(fallbackAt(next.deadline_time))} (T-${REFRESH_FALLBACK_H}h). Say that in the ask and in the item body in one plain line ("Oppdatert forslag kommer når GW${gw - 1} er ferdig, senest ${fmtOslo(fallbackAt(next.deadline_time))}"), so Snorre knows an update is coming and can wait for it.`
        : `GW${gw - 1}'s post-mortem is on main. Read its Learnings and Adjustments first; they are the constraints for this week.`,
    });
    fw.phase = "researching";
    fw.attempts += 1;
    fw.spawned_at = nowIso();
    fw.baseline = baseline;
    if (prevPrNow) fw.prev_read_from_pr = prevPrNow;
    saveState(state); // latch BEFORE dispatch
    ensureItem(gw, next.deadline_time); // the session attaches with --item gw<N>
    const conv = acpSpawn(`FPL GW${gw} research`, `GW${gw} deadline is ${next.deadline_time} (${T.toFixed(0)}h away). Read ${brief} and follow it exactly.`, { mode: EXEC_MODE });
    fw.conversation = conv;
    log(gw, "research-spawned", conv);
    ntfy({ kind: "status", title: `FPL GW${gw}: research i gang`, click: itemUrl(gw, convLink(conv)), msg: `Frist ${fmtOslo(next.deadline_time)}. Forslag kommer når agenten er ferdig. ${conv}` });
    saveState(state);
    return;
  }

  if (fw.phase === "researching") {
    const proposalPath = path.join(STATE_DIR, "proposals", `gw${gw}.json`);
    if (fs.existsSync(proposalPath)) {
      let proposal;
      try {
        proposal = JSON.parse(fs.readFileSync(proposalPath, "utf8"));
      } catch (e) {
        log(gw, "proposal-unreadable", String(e));
        saveState(state);
        return;
      }
      if (proposal.error) {
        // The agent hit the stale-data hard stop and said so instead of waiting.
        if (!DRY) fs.renameSync(proposalPath, proposalPath + `.error-${Date.now()}`);
        fw.phase = "idle";
        log(gw, "research-aborted", proposal.error);
        if (proposal.error === "auth") authAlert(state, gw, T);
        saveState(state);
        return;
      }
      fw.phase = "proposed";
      fw.proposed_at = nowIso();
      fw.pr_url = proposal.pr_url || null;
      fw.page_url = proposal.page_url || null;
      log(gw, "proposed", proposal.summary || "");
      // The click opens the gameweek's huddle item (the ask, the proposal page,
      // the log); the page, then the shelf URL, only when there is no item.
      const click = huddleLink("item", `gw${gw}`) || visualUrl(gw, "proposal", proposal.page_url || proposal.pr_url);
      ntfy({
        kind: "proposal", title: `FPL GW${gw}: forslag klart`,
        prio: "high",
        click,
        msg: `${proposal.summary || "Se PR."} Frist ${fmtOslo(next.deadline_time)}. ${click ? "Trykk for saken i huddle: siden, loggen og valgene. " : ""}Gjør byttene i appen, så ser jeg det.`,
      });
      saveState(state);
      return;
    }
    const age = (now - new Date(fw.spawned_at).getTime()) / 36e5;
    if (age >= RESPAWN_AFTER_H) {
      if (fw.attempts >= MAX_ATTEMPTS) {
        if (!fw.alerted) {
          fw.alerted = nowIso();
          ntfy({ kind: "alarm", title: `FPL GW${gw}: research sitter fast`, prio: "high", click: itemUrl(gw, convLink(fw.conversation)), msg: `${MAX_ATTEMPTS} forsøk, ingen proposal. Frist ${fmtOslo(next.deadline_time)}. Sjekk ${fw.conversation}` });
        }
      } else {
        fw.phase = "idle"; // next tick re-spawns with a fresh baseline
        log(gw, "research-timeout", `attempt ${fw.attempts} produced nothing in ${age.toFixed(1)}h`);
      }
    } else {
      log(gw, "researching", `${age.toFixed(1)}h in`);
    }
    saveState(state);
    return;
  }

  if (fw.phase === "proposed") {
    // The research and refresh agents rewrite this file while the tick is here;
    // a half-written or broken file costs one tick, never the phase.
    let proposal;
    try {
      proposal = JSON.parse(fs.readFileSync(path.join(STATE_DIR, "proposals", `gw${gw}.json`), "utf8"));
    } catch (e) {
      log(gw, "proposal-unreadable", String(e));
      saveState(state);
      return;
    }
    refreshStep(state, fw, gw, T, next, season, proposal);
    const team = await fetchJson(`my-team/${ENTRY}/`, { auth: true });
    if (team.status === 401 || team.status === 403) {
      authAlert(state, gw, T);
      saveState(state);
      return;
    }
    if (!team.body) {
      log(gw, "fetch-failed", `my-team ${team.status}`);
      saveState(state);
      return;
    }
    authOk(state);
    const cmp = compareToProposal(teamShape(team.body), fw.baseline, proposal);
    if (cmp.status !== fw.last_status) {
      log(gw, "team-status", `${fw.last_status || "-"} -> ${cmp.status} (${cmp.ok}/${cmp.total})`);
      fw.last_status = cmp.status;
      // matched-by-default = the proposal was "roll it" and the team already
      // looks like that; nothing to nudge about and nothing the human did.
      if (cmp.status !== "pending" && cmp.status !== "matched-by-default" && !fw.acted_at) {
        fw.acted_at = nowIso();
        const open = Object.entries(cmp.checks).filter(([, v]) => !v).map(([k]) => k);
        ntfy({
          kind: "status", title: `FPL GW${gw}: ser at du har gjort noe (${cmp.status})`,
          click: itemUrl(gw),
          msg: open.length ? `Gjenstår fra forslaget: ${open.join(", ")}. Frist ${fmtOslo(next.deadline_time)}.` : `Laget matcher forslaget. Frist ${fmtOslo(next.deadline_time)}.`,
        });
      }
    }
    saveState(state);
    return;
  }

  saveState(state);
}

// ----------------------------------------------------------------------------- refresh
// One more research run for a gameweek proposed before GW N-1 was written up.
// Trigger, first that holds: GW N-1's Outcome on main; its outcome PR open (the
// learnings exist on the branch, and a merge waits for a human); T <= the
// fallback. Never inside REFRESH_MIN_H. Bounded like research: MAX_ATTEMPTS,
// then one alarm. Done when the agent rewrites proposals/gw<N>.json with a
// refreshed_at newer than the spawn.
function refreshStep(state, fw, gw, T, next, season, proposal) {
  if (!refreshDue(state, fw, gw)) return;
  const rf = (fw.refresh ||= { attempts: 0 });
  if (rf.done_at) return;

  if (rf.spawned_at) {
    if (proposal.refreshed_at && new Date(proposal.refreshed_at) >= new Date(rf.spawned_at)) {
      rf.done_at = nowIso();
      rf.changed = !!proposal.refresh?.changed;
      fw.pr_url = proposal.pr_url || fw.pr_url;
      fw.page_url = proposal.page_url || fw.page_url;
      log(gw, "refreshed", `${rf.changed ? "changed" : "unchanged"}: ${proposal.summary || ""}`);
      const click = huddleLink("item", `gw${gw}`) || visualUrl(gw, "proposal", proposal.page_url || proposal.pr_url);
      ntfy({
        kind: "proposal",
        title: rf.changed ? `FPL GW${gw}: forslaget er endret` : `FPL GW${gw}: forslaget står`,
        prio: rf.changed ? "high" : "default",
        click,
        msg: `Oppdatert etter GW${gw - 1}. ${proposal.summary || ""} Frist ${fmtOslo(next.deadline_time)}.`,
      });
      return;
    }
    const age = (Date.now() - new Date(rf.spawned_at).getTime()) / 36e5;
    if (age < REFRESH_RESPAWN_H) return log(gw, "refreshing", `${age.toFixed(1)}h in (${rf.trigger})`);
    if (rf.attempts >= MAX_ATTEMPTS) {
      if (!rf.alerted) {
        rf.alerted = nowIso();
        ntfy({ kind: "alarm", title: `FPL GW${gw}: oppdateringen sitter fast`, prio: "high", click: itemUrl(gw, convLink(rf.conversation)), msg: `${MAX_ATTEMPTS} forsøk uten oppdatert forslag. Det første forslaget gjelder. Frist ${fmtOslo(next.deadline_time)}.` });
      }
      return;
    }
    log(gw, "refresh-timeout", `attempt ${rf.attempts} produced nothing in ${age.toFixed(1)}h`);
    rf.spawned_at = null; // falls through: re-spawn now
  }

  if (T < REFRESH_MIN_H) {
    if (!rf.too_late) {
      rf.too_late = nowIso();
      log(gw, "refresh-too-late", `T-${T.toFixed(1)}h, the first proposal stands`);
    }
    return;
  }
  const pmDone = !!state.postmortem[gw - 1]?.done;
  const prevPr = pmDone ? null : openPrForBranch(`gw${gw - 1}-outcome`);
  const trigger = pmDone ? "outcome-on-main" : prevPr ? "outcome-pr-open" : T <= REFRESH_FALLBACK_H ? "fallback" : null;
  if (!trigger) return log(gw, "refresh-waiting", `gw${gw - 1} post-mortem not out; refresh when it is, at the latest ${fallbackAt(next.deadline_time)} (T-${REFRESH_FALLBACK_H}h)`);

  const TRIGGER_NOTE = {
    "outcome-on-main": `GW${gw - 1}'s Outcome and Learnings are on main: read \`docs/gw-decisions/${season}/gw${gw - 1}.md\` from \`origin/main\`.`,
    "outcome-pr-open": `GW${gw - 1}'s post-mortem is written but not merged (${prevPr}). Read it from the branch: \`git -C ${REPO} fetch -q origin && git -C ${REPO} show origin/gw${gw - 1}-outcome:docs/gw-decisions/${season}/gw${gw - 1}.md\`. Its Learnings are the constraints even before the merge.`,
    fallback: `**GW${gw - 1}'s post-mortem has not come** and the deadline is ${T.toFixed(0)}h away, so this is the fallback refresh. There are no GW${gw - 1} Learnings: read GW${gw - 1}'s final results from the API (\`event/${gw - 1}/live/\`, \`entry/${ENTRY}/event/${gw - 1}/picks/\`) and say so in the doc.`,
  }[trigger];
  const brief = renderBrief("refresh", {
    GW: gw,
    PREV: gw - 1,
    SEASON: season,
    PROJECT,
    REPO,
    ENTRY,
    DEADLINE: next.deadline_time,
    HOURS_LEFT: T.toFixed(0),
    TRIGGER: trigger,
    TRIGGER_NOTE,
    FIRST_PR: fw.pr_url || "(none)",
    FIRST_PROPOSED_AT: fw.proposed_at || "(unknown)",
    PROPOSAL_JSON: path.join(STATE_DIR, "proposals", `gw${gw}.json`),
    RESEARCH_BRIEF: path.join(STATE_DIR, "briefs", `gw${gw}-research.md`),
  });
  rf.attempts += 1;
  rf.spawned_at = nowIso();
  rf.trigger = trigger;
  saveState(state); // latch BEFORE dispatch
  const conv = acpSpawn(`FPL GW${gw} refresh`, `GW${gw} was proposed before GW${gw - 1} was written up; refresh it now (${trigger}). Deadline ${next.deadline_time} (${T.toFixed(0)}h away). Read ${brief} and follow it exactly.`, { mode: EXEC_MODE });
  rf.conversation = conv;
  log(gw, "refresh-spawned", `${trigger} ${conv}`);
}

// The one deadline buzz per gameweek, in whatever phase the tick finds the GW.
// Latched in state (fw.deadline_buzzed) so it never repeats; the click lands
// on the GW's huddle item (the ask, the page, the log), the analysis
// conversation only when huddle has no item. The team status is the last one the
// proposed-phase watch saw, so the line can say whether he has acted.
function deadlineBuzz(fw, gw, T, next) {
  if (T > DEADLINE_BUZZ_H || fw.deadline_buzzed) return;
  fw.deadline_buzzed = nowIso();
  const team = {
    pending: "ingen endringer sett siden forslaget",
    "matched-by-default": "forslaget var å rulle, laget står",
    matched: "laget matcher forslaget",
    partial: "delvis gjort, se forslaget",
    diverged: "laget er endret, men ikke som foreslått",
  }[fw.last_status];
  const line = fw.phase === "proposed" ? (team ? `Laget: ${team}.` : "Forslaget ligger i PR-en.") : "Forslaget er ikke klart ennå.";
  const where = fw.page_url || fw.pr_url;
  ntfy({
    kind: "status", title: `FPL GW${gw}: ${T < 3 ? Math.round(T * 60) + " min" : Math.round(T) + "t"} til frist`,
    prio: "high",
    click: itemUrl(gw, convLink(fw.conversation)),
    msg: `Frist ${fmtOslo(next.deadline_time)}. ${line}${where ? ` ${where}` : ""}`,
  });
  log(gw, "deadline-buzzed", `T-${T.toFixed(1)}h ${fw.phase} ${fw.last_status || "-"}`);
}

// ONE buzz (and one login start) per dead login. The marker lives in state
// until my-team answers 200 again (authOk clears it). A 6h cooldown fired four
// times for a single dead login on 2026-09-16/17 (22:08, 03:07, 16:10, ...);
// the keepalive job owns the retries, the phone only needs to hear it once.
function authAlert(state, gw, T) {
  log(gw, "auth-dead", `my-team 401, T-${T.toFixed(1)}h`);
  if (state.auth?.login_dead_buzzed) return;
  state.auth = { ...state.auth, login_dead_buzzed: nowIso() };
  // The fix is a login through the oauth-broker, and the BOX has to start it:
  // `auth-keepalive.sh --login` runs `oauth-token login fpl --force`, which
  // prints + ntfy-sends the broker's approve link and waits (20 min) for the
  // human. Detached, so the tick never blocks on a phone; the link arrives as
  // its own notification right after this one. (Until 2026-09-17 this pointed
  // at fpl-auth.beast.go, the box's own paste-back page; the broker's approve
  // page is that page now.)
  const keepalive = path.join(REPO, "scripts", "auth-keepalive.sh");
  if (DRY) {
    console.log(`DRY ${keepalive} --login (detached)`);
  } else {
    try {
      const child = spawn("nohup", [keepalive, "--login"], { cwd: REPO, detached: true, stdio: "ignore" });
      child.unref();
    } catch (e) {
      log(gw, "auth-login-spawn-failed", String(e?.message || e));
    }
  }
  ntfy({
    kind: "alarm", title: "FPL: innloggingen er død",
    prio: T < 24 ? "urgent" : "high",
    click: "https://oauth.go.vongohren.me/device",
    msg: `my-team svarer 401 og GW${gw}-fristen er om ${Math.round(T)}t. Godkjenn lenken i neste varsel (oauth-broker), logg inn hos Premier League og lim inn 404-adressen på samme side — så fortsetter loopen av seg selv.`,
  });
}

// my-team answered 200: the login is alive, so the next dead one buzzes again.
function authOk(state) {
  state.auth = { ok: nowIso() };
}

function fmtOslo(iso) {
  return new Date(iso).toLocaleString("nb-NO", { timeZone: "Europe/Oslo", weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

main().catch((e) => {
  log(null, "tick-crashed", String(e?.stack || e));
  process.exit(0); // never a red job for a transient error; the next hour retries
});
