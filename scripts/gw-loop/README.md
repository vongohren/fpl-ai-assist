# gw-loop: the gameweek cycle, automated forwards and backwards

One hourly job, `fpl-gw-loop`, runs `tick.sh`. The tick is deterministic (no LLM): it
reads the public FPL API, works out which phase every gameweek is in, and wakes an
agent only at the three points where judgement is needed. The rest of the hour it
watches the team; the phone hears from it once per event, never on a timer.

Everything a gameweek produces is delivered into the season's **huddle project**
(`season-26-27`, https://huddle.go.vongohren.me/p/season-26-27): one item per gameweek, the
decision log as a pinned memory doc, the proposal and outcome pages as visuals, Snorre's
choices as asks and decisions on the item. He reads, comments and decides there; a PR is
where the record lands, not where he is asked. See "The huddle project" below.

```
            T-72h                    deadline              FPL finalises
              │                         │                       │
  idle ──► researching ──► proposed ──► locked ────────────► post-mortem ──► (feeds next research)
           (agent)         (tick:       (agent: record        (agent: Outcome + Learnings)
           proposal +      watch team,  what was done
           PR + JSON)      buzz once)   vs proposed)
```

| Phase | Trigger (tick decides) | Who acts | Output | Item `gw<N>` |
|---|---|---|---|---|
| **research** | next deadline ≤ 72h **and** previous GW's Outcome is on main (or deadline ≤ 24h) | agent, `briefs/research.md` | the community data (`community.mjs --put`), `gw<N>.md` with a `## Proposal`, PR `gw<N>`, **the proposal page** (`proposal-page.mjs --publish`, linked as visual `life/fpl-gw<N>-proposal`), memory `gw/gw<N>.md` pinned, a report, the ask, `proposals/gw<N>.json` last | tick adds it (`proposed`); agent → `working`, then → `needs_human` with the ask |
| **proposed** | `proposals/gw<N>.json` exists | tick (and the attached research agent, for answers and comments) | ntfy, click opens item `gw<N>` on huddle (the page, the log and the ask); then hourly: compare `my-team` with the snapshot taken at research time and the proposal → `pending / partial / matched / diverged` | agent → `working` once the answer is taken in |
| **refresh** | research ran before GW N-1's post-mortem landed (a short turnaround), and now: GW N-1's outcome PR is open or on main, or T ≤ 12h if it never comes (never inside 3h) | agent, `briefs/refresh.md` | the same deliverables re-decided on GW N-1's Learnings and the newer community data: `## Proposal` rewritten in place with a `### Refresh` block (what changed), page re-published, the ask replaced only if the call changed, `proposals/gw<N>.json` rewritten with `refreshed_at` last | agent → `working`, then back to `needs_human` if there is a new ask |
| **lock** | deadline passed, picks public | agent, `briefs/lock.md` | `## Decision` under the Proposal, ledger row, flags re-aimed at the real decision, README line, memory updated, a report | tick → `working` if the ask is still open |
| **post-mortem** | `events[N].finished && data_checked` (cache-busted), no 0-minute starter with empty `automatic_subs` | agent, `briefs/postmortem.md` | Outcome, `calibrate.mjs --put` (actuals, new `w`), flag outcomes, ledger, Learnings; PR `gw<N>-outcome`; **the outcome page** (`outcome-page.mjs --publish`, linked as visual `life/fpl-gw<N>-outcome`), memory updated, a report (`done` → `ready_for_review`) | tick → `resolved` when the Outcome is on main |

The forward run reads the backward run: research for GW N waits for GW N-1's Outcome to
land on `origin/main` (up to the 24h mark), and the brief tells the agent to treat the
Adjustments as constraints.

**A short turnaround does not skip that.** When GW N's 72h window opens while GW N-1 is still
being played (GW13, a midweek round, opened with six GW12 games left), research runs at once
and its brief says it is the first of two runs. The gameweek is then marked for a **refresh**
(`refreshDue` in `tick.mjs`: research spawned before `postmortem[N-1].done`). Every tick in
`proposed` checks it: the refresh agent is spawned the first time GW N-1's outcome PR is open
(its Learnings exist on the branch; the merge waits for a human) or its Outcome is on main, and
at the latest at T-12h (`FPL_LOOP_REFRESH_FALLBACK_H`), never inside T-3h
(`FPL_LOOP_REFRESH_MIN_H`). While it waits, `events.jsonl` says `refresh-waiting` each hour
with the fallback time, and `tick.sh --status` prints `refresh: {due, waits_for,
fallback_at, ...}`. When the agent rewrites `proposals/gw<N>.json` with `refreshed_at`, the
tick sends one `proposal` buzz: "forslaget er endret" or "forslaget står". The T-24h case is different: if research runs inside 24h because GW N-1's outcome PR is open but unmerged, its brief reads the Learnings off that branch (`fw.prev_read_from_pr`), and no refresh follows.

## The huddle project

The season's project is `season-26-27` on huddle; its `shape.md` (memory) says what lives
where, and is the source for this section. The tick derives the name from the season
(`season-<yy>-<yy>`; `FPL_LOOP_PROJECT` overrides, empty turns huddle off).

| Thing | In huddle | Source of truth |
|---|---|---|
| A gameweek | item `gw<N>`, research to post-mortem | the item |
| The decision log | memory `gw/gw<N>.md`, pinned, commentable line by line | `docs/gw-decisions/<season>/gw<N>.md` in git (the next run reads git) |
| The proposal page | visual `life/fpl-gw<N>-proposal` | `proposal-page.mjs` |
| The outcome page | visual `life/fpl-gw<N>-outcome` | `outcome-page.mjs` |
| What Snorre must decide | `item move gw<N> needs_human --ask ... --valg` (one choice) or `arcforge project decide` (several) | his answer, quoted as data |
| Community research | collection `community`, doc `gw<N>` and doc `weight` | the collection |

**The item's life:** `proposed` (the tick adds it when it spawns research) → `working`
(the research agent attaches with `--item gw<N>`) → `needs_human` (proposal ready; the ask
carries the choice) → `working` (answer taken in, doc and page updated) → stays `working`
through the lock → `ready_for_review` (the post-mortem's report) → `resolved` (the tick,
when the Outcome is on main). Each phase submits its report to the item
(`arcforge project report submit <file> --item gw<N>`; files in `reports/`), so the item's
history is the gameweek's history.

**Comments and answers** reach the session attached to the gameweek: the research agent
stays attached after it hands over, so an answer or a comment on the page or the log
wakes it. It changes git first, then `memory put`, then answers in the thread
(`arcforge project visual reply`) and moves the item back to `working`.

**What the tick does on huddle**, all best-effort (a huddle that cannot be reached is an
`huddle-failed` line in `events.jsonl`, never a missed spawn or buzz): `item add gw<N>`
before it spawns research (or a lock or post-mortem for a gameweek that has no item),
idempotent; at the lock, `needs_human` → `working` (the deadline answered the ask); when
the Outcome lands on main, → `resolved` (through `ready_for_review` if no report moved it
there). Every call is `arcforge project ... --project <name>` from the repo, so the agent
spawns keep `--cwd /workspace/fpl-ai-assist` (the `fpl` MCP server comes from that cwd's
`.mcp.json`). In a dry run the reads (`item ls`, `link`) run and the writes are printed.

## Community research, as data

The community is three numbers per player per gameweek, stored in the huddle
collection `community` (project `season-26-27`, schema `scripts/gw-loop/community.schema.json`),
doc `gw<N>`, mirrored at `/workspace/.spawn/fpl-gw-loop/community/gw<N>.json`:

- **crowd** (FPL API, computed): ownership, net transfers this round and their share of owners,
  this round's price change, and how many of the overall top 50 fielded / captained the player
  (their picks for GW N-1: GW N's are private until the deadline).
- **consensus**: other sites' expected points for GW N (RotoWire's rankings to start), from the
  `gw<N>-projections.json` the research session writes (`[{element, source, url, value}]`); the
  mean over sources.
- **stances**: one record per source per player, from `gw<N>-stances.json`
  (`[{element, source, url, date, stance: buy|sell|hold|captain|avoid, quote}]`).

`community.mjs --gw <N> --projections <f> --stances <f> --put` builds the doc and prints a
per-player summary. `proposal-page.mjs` then blends: **blended = (1 - w) × calc + w × consensus**
for GW N (calc alone where no site projects the player), and `blended_six` = the six-week calc with
only GW N's part blended. The page ranks and picks on the blended number everywhere (XI vs keeping
the squad, the six-week comparison, the transfers line, the armband with GW6's 0.5 rule against the
field's captain, shown as "Armband on the blend"), shows calc / consensus / blend side by side in
"Calc against the consensus" (the list is folded behind "Show the list (N players)": it holds every player a site projects), and lists under **"The crowd says"** every pick most stance sources
are against (two thirds, i.e. max(2, ⌈2N/3⌉) of the N sources that published: sell/avoid on a player we keep or
buy, captain on someone other than ours). It writes each player's `decision` block back into the
doc; `--publish` (or `--put`) also puts the doc on huddle. It does not link the visual.

w comes from the `weight` doc (`community/weight.json`, else huddle, else 0 and the page says so). `--w` overrides it for one page (GW15 #2 caps it at 0.3 while the consensus is the worse source); the page then names both, the override and what the weight doc says. The call's Chip row lists the chips still to play from `my-team`, labelled by the proposal's optional `chip_plan` (`{"bboost": "GW19", "note": "..."}`).
`calibrate.mjs --gw <N> --put` runs in the post-mortem once FPL has finalised (it refuses before):
it fills `actual` for every player in `gw<N>`, scores calc and consensus by mean absolute error on
the same player-weeks over the last six gameweeks with data, and writes `weight`: **fixed** at the
starting value until six gameweeks have data, then **inverse-variance**,
w = err_calc² / (err_calc² + err_consensus²). `calibrate.mjs --init --w <w> --put` writes the
starting doc. The outcome page shows the week's calc vs consensus vs actual in its own section
(hidden when there is no community doc).

```bash
node scripts/gw-loop/community.mjs --gw 11 --projections /workspace/.spawn/fpl-gw-loop/community/gw11-projections.json --stances /workspace/.spawn/fpl-gw-loop/community/gw11-stances.json --put
node scripts/gw-loop/proposal-page.mjs --gw 11 --publish        # blended, writes decision, puts gw11
node scripts/gw-loop/calibrate.mjs --gw 11 --put                # after finalisation: actuals + weight
```

Every decision rule in `briefs/research.md` runs on blended (the 1.5 six-week tie band, the
0.3 starter margin, GW6's 0.5 armband rule), and each entry under "The crowd says" needs its
own line in the doc. The stance sources are a fixed list in `briefs/research.md` (Fantasy
Football Scout, RotoWire, The False 9, Fantasy Football Fix), set by decision dc-100 H2 and
changed only through the brief. `get_community_trends` is a source finder only: the briefs never cite its
counts or its sentiment.

## Snorre's inputs, scored against the data

Every suggestion he makes on a gameweek (a comment or an answer that proposes a player, a
formation, a captain, a chip), taken or not, is priced before kickoff as `I<n>` under
`### Your inputs` in the Proposal, with concrete alternatives named then, so nothing is
picked with hindsight (`briefs/research.md`; the lock adds his overrides). The post-mortem
scores each one in `### Your inputs, evaluated` (his idea minus the data's call, in actual
points: YOU WERE RIGHT / DATA WAS RIGHT / LEVEL / RUNNING), carries the season's
`## Inputs ledger`, and opens the Learnings with `### Your inputs: the reflection`: a read
that has been right 3 or more times net becomes an adjustment the research applies. The
outcome page shows it as "Your calls against the data". Since GW15 (2026-12-10).

## What it never does

**No transfers, no captaincy, no chips on its own.** The proposal is a document; the human
decides; the tick sees the team change via the authenticated `my-team` endpoint and reports
whether it matches. Since 2026-12-10 the research and refresh sessions run in
`bypassPermissions` (set with `acp config <conv> mode` right after the spawn;
`FPL_LOOP_EXEC_MODE` overrides), because auto mode's classifier blocked `make_transfers`
even after Snorre said "execute" (GW7, GW13, GW15). The gate is the brief: the session runs
`make_transfers` / `save_team` only on his explicit "execute" for that gameweek, exactly as
he chose, and never on its own or on a page comment. The tick never executes.

## Notifications (ntfy, phone)

Every click lands on huddle: the gameweek's item, or the page as a visual inside the
project (comments and the ask next to it). The fallback, when huddle has no item or cannot
be reached, is what it was before: the conversation, the shelf URL, the console root.

Since 2026-11-04 (Snorre: "only when there is a proposal") the phone hears **one** thing per
gameweek: the proposal. Everything else in the cycle is followed on the huddle item and is
not buzzed. Each call in `tick.mjs` carries a `kind`; only the kinds in
`FPL_LOOP_NTFY_KINDS` (default `proposal,alarm`) are sent, the rest are logged as
`ntfy-skipped` in `events.jsonl`, so the history still shows them.

| When | Kind | Sent? | Message |
|---|---|---|---|
| refreshed proposal landed | `proposal` | **yes** | "FPL GW13: forslaget er endret" (high) or "forslaget står" (default), summary, click opens the item. Only in a gameweek that needed a refresh |
| refresh stuck three times | `alarm` | yes | "oppdateringen sitter fast" (high); the first proposal stands |
| proposal landed | `proposal` | **yes** | "FPL GW5: forslag klart" (high), summary, click opens item `gw5` on huddle (the page, the log and the ask); the proposal visual, the shelf page or the PR when there is no item |
| an agent produced nothing in 6h, three times | `alarm` | yes | "research / post-mortem sitter fast" (high) |
| research for GW N held because GW N-1's outcome PR is open and unmerged | `alarm` | yes | "FPL GW6: forslaget venter på GW5" (high), click opens the outcome PR; ONCE per gameweek (`forward.<N>.held_buzzed`). Without the merge the proposal comes at T-24h instead of T-72h |
| `my-team` answers 401 | `alarm` | yes | "innloggingen er død" (high; urgent inside 24h) and the tick starts `auth-keepalive.sh --login` detached, so the oauth-broker's approve link arrives as the next notification; ONCE per dead login (`auth.login_dead_buzzed`, cleared when `my-team` answers 200 again) |
| research spawned | `status` | no | "FPL GW5: research i gang" |
| team changed | `status` | no | "ser at du har gjort noe (partial)" |
| deadline ≤ 10h | `status` | no | "FPL GW5: 10t til frist". Still latched once per gameweek (`deadline_buzzed`), only not sent |
| deadline passed | `status` | no | "FPL GW5 låst: matched" |
| gameweek finalised | `status` | no | "FPL GW5 ferdig: 75 poeng (snitt 69)" |
| post-mortem PR open | `status` | no | "FPL GW5: post-mortem klar". The PR still needs a merge; if it is still open when the next research is due, the alarm above fires |

To turn a status buzz back on, add `status` to `FPL_LOOP_NTFY_KINDS` in the job's
environment; to silence the alarms too, set it to `proposal`.

Agents themselves are told **not** to message the human; every buzz comes from the
tick, so there is exactly one voice. The one thing an agent sends him is the ask on the
item, which huddle shows on the project page; it is a question with options, never a
paragraph.

## State

`/workspace/.spawn/fpl-gw-loop/` (durable across respawn, not in git):

```
state.json              phases per GW, attempts, deadline buzz sent, baseline team snapshot, auth marker
events.jsonl            one line per decision the tick took (grep this first)
briefs/gw5-research.md  the rendered brief the agent was told to read (also -refresh, -lock, -postmortem)
snapshots/gw5-team.json my-team at research time = the "pending" baseline
proposals/gw5.json      written by the research AGENT (schema in briefs/research.md)
locks/gw5.json          proposal vs actual picks, written by the tick after the deadline
community/gw5.json      the community data (community.mjs), plus the research run's
                        gw5-projections.json / gw5-stances.json and weight.json
reports/gw5-research.md each phase's report, as submitted to item gw5
```

Every agent spawn is latched into `state.json` **before** `acp spawn` runs, so a crash
mid-dispatch costs one wake-up and never loops. An agent that produces nothing in 6h is
presumed dead and re-spawned, at most 3 times, then the human is buzzed.

## The proposal page

`proposal-page.mjs` is the visual a research run ends with, the forward twin of the
outcome page and deterministic for the same reason. It reads the proposal JSON
(`proposals/gw<N>.json`, or `--proposal <file>`), the live FPL API and the research
agent's sourced `notes`, and renders, always in this order: the "calculated, not
predicted" warning; the call (chip, transfers, captain, calculated XI against the
best XI of the current squad, the zero-transfer line); the pitch (XI by position,
bench below, new vs kept, this week's opponent coloured by difficulty); transfers out
→ in side by side and who is kept (each with a rising/falling price mark); **prices**
(the fifteen we own plus the incoming players: now, sell, this round's price change,
net transfers this round and rising/falling/flat, with bought and season change under
the name and the squad's sell value against its value; bought and sell from the
authenticated `my-team`, or derived from the public transfer history without a token);
one card per proposed player (season numbers,
last five matches with scores, next six fixtures, both teams' form, head-to-head,
sourced "why", news, calculated points, feedback buttons); the same cards for the
players sold; the feedback box (the reactions as text to copy into the session,
since a shelf page cannot send anything back); how the calculation works; a table
view. It wears the house brand through `brand.mjs`, the same way as the outcome
page: readout rows instead of stat tiles, rows that open instead of cards, the pitch
on the brand's own green (`--plate-gran-soft`) and FPL difficulty on the brand's
diverging pair (tram blue easy, oker hard).

The calculated points are the GW6 research model in JavaScript: xG/xA per 90 shrunk
halfway to the positional mean, team strength from underlying xG for and against
(shrunk halfway to the league mean), Poisson clean sheets, DC-threshold odds, times
the chance of starting (minutes × FPL flag, or the agent's `avail` override). They
are labelled `calc` everywhere they appear.
Since GW17 (GW16 #2) each fixture also takes off the chance of a booking, yellow cards per start capped at one.
Since GW18 a match counts as played once it is `finished_provisional`: research often runs while the previous
gameweek is still on, when the players' minutes and xG already hold the match but `finished` is still false.
A match being played at that moment is still half counted, so read the numbers between kickoffs.

With `"chip": "freehit"` the page compares this gameweek only: the "Next 6 GWs" row is left out (the squad lives one
week), the transfers are summed on this gameweek's blend, the transfer tiles show this gameweek only, and the Chip row says the old squad comes back.

```bash
node scripts/gw-loop/proposal-page.mjs --gw 6                     # writes /tmp/fpl-gw6-proposal.html
node scripts/gw-loop/proposal-page.mjs --gw 6 --publish           # publishes fpl-gw6-proposal, prints the URL
node scripts/gw-loop/proposal-page.mjs --gw 6 --notes notes.json  # notes from a file instead of the JSON
```

## The outcome page

`outcome-page.mjs` is the visual a post-mortem ends with, and it is deterministic on
purpose: the same sections in the same order every gameweek, so the human reads a
familiar page and never a fresh design. It wears the house brand, read at build time from
the brand skill's `starter.html` by `brand.mjs` (so a brand change lands without a PR
here; `BRAND_DIR` overrides the path, and a missing brand skill is an error). Title and
readout (net points vs average, rank move, GW rank, captain, bench, season), mini-leagues
(every classic league of type `x`, us highlighted, with this week's score), **where the
points went** (the overall top 50's effective ownership against our multiplier, times
points, by player and by club), **bought against sold** (this week's transfers as FPL
pairs them, and every transfer of the season with the points each side scored while we
held the buy), who scored it (all 15 picks, captain doubled, bench not counted), points
vs average and overall rank, the armband ledger (rebuilt from the API: the pick carrying
the multiplier vs `most_captained`), **what other teams would have scored** (the
`### Other teams, scored` table in `gw<N>.md`, against ours and the average; hidden without
one), the flags (parsed from `### Flag outcomes` in
`gw<N>.md` and grouped by their `(+N)` / `(-N)` / `(=)` / `(?)` read, so run it after
the doc is written), Snorre's calls against the data with each input's week-by-week trail
(from the `## Inputs ledger` of every log so far), and a table view. Phone-first, dark mode, tooltips, self-contained.

```bash
node scripts/gw-loop/outcome-page.mjs --gw 5              # writes /tmp/fpl-gw5-outcome.html, prints the path
node scripts/gw-loop/outcome-page.mjs --gw 5 --publish    # publishes fpl-gw5-outcome, prints the URL
```

A new section is a change to this script (and a note here), never a one-off in a
post-mortem session.

## Operating it

```bash
scripts/gw-loop/tick.sh --status      # season, current/next GW, hours to deadline, full state
scripts/gw-loop/tick.sh --dry-run     # what this tick WOULD do, changes nothing, sends nothing
scripts/gw-loop/tick.sh               # one real tick (what cron runs)
jobctl log fpl-gw-loop                # cron's view
tail -20 /workspace/.spawn/fpl-gw-loop/events.jsonl
```

Install / remove:

```bash
jobctl add "7 * * * *" fpl-gw-loop -- /workspace/fpl-ai-assist/scripts/gw-loop/tick.sh
jobctl rm fpl-gw-loop
```

Re-running a phase by hand: delete the GW's entry from `state.json` (and the matching
`proposals/`, `locks/` file) and run a tick. The huddle item is not reset by that; move it
by hand if it should start over (`arcforge project item move gw<N> working --project season-26-27`).

To try a change to the tick without touching the live state, copy it and dry-run against
the copy (the reads go to huddle, nothing is written there):

```bash
cp -r /workspace/.spawn/fpl-gw-loop /tmp/gwloop-$(acp self)
FPL_LOOP_STATE=/tmp/gwloop-$(acp self) node scripts/gw-loop/tick.mjs --dry-run
```

To make the loop re-propose after the human
rejects a proposal, remove `proposals/gw<N>.json` and set `forward.<N>.phase` to `idle`.

Env overrides, all optional: `FPL_LOOP_REPO`, `FPL_LOOP_STATE`, `FPL_LOOP_BRIEFS`,
`FPL_LOOP_LEAD_H` (default 72), `FPL_LOOP_DEADLINE_BUZZ_H` (default 10), `FPL_LOOP_NTFY`,
`FPL_LOOP_NTFY_KINDS` (default `proposal,alarm`, see Notifications),
`FPL_LOOP_ACP`, `FPL_LOOP_ARCFORGE`, `FPL_LOOP_PROJECT` (default `season-<yy>-<yy>`, empty
= no huddle), `ACP_CONSOLE_URL`, `FPL_LOOP_ARTIFACTS`, plus `FPL_MANAGER_ID`
and `FPL_X_API_AUTH` (default: read from `~/.fpl/secrets.env`, the file the keepalive
job rotates).

## Why it looks like this

- **Deterministic gate, agent judgement.** The GW3 one-shot gate
  (`/workspace/.spawn/fpl-gw-finalisation/gate`) and the GW4 `fpl-gw4-postmortem` job
  were both hand-armed per gameweek, backward only, and each needed a session to
  remember to arm the next one. This replaces both with one season-long clock.
- **Cache-busted bootstrap, two flags, autosub veto.** Inherited from the GW3 gate. In
  GW4 the MCP server's 24h bootstrap cache reported `is_finished: false` for most of a
  day after the live API had finalised; the tick never goes through the MCP.
- **Snapshot at research time.** "Has the human acted" is answered by diffing the team
  against how it looked when the proposal was made, not against the proposal alone, so
  a proposal to roll the transfer does not read as "acted" and a human who does
  something *else* reads as `diverged`, which the lock phase then records honestly.
- **One voice.** Agents write documents; the tick talks to the phone. Otherwise every
  spawn produces its own notification and the human gets three buzzes per event.
- **Huddle, not a bare link** (2026-11-04). A buzz that opened an artifact gave Snorre a
  page he could read but not answer; the questions sat in PR prose and the conversation.
  On huddle the page, the log, the question and the history of the gameweek are one item,
  and a comment reaches the session that can act on it.
