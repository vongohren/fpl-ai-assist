# FPL GW{{GW}} refresh brief (forward phase, second run)

You were woken by the deterministic gameweek loop (`scripts/gw-loop/tick.mjs`), not by
a human. Deadline: **{{DEADLINE}}** (about {{HOURS_LEFT}}h away). Season folder:
`docs/gw-decisions/{{SEASON}}/`. Manager entry {{ENTRY}}. Repo: `{{REPO}}`.

**Why you exist.** GW{{GW}}'s research ran at {{FIRST_PROPOSED_AT}}, before GW{{PREV}} was
finalised, so its proposal ({{FIRST_PR}}) was written without GW{{PREV}}'s Learnings. The
outcome of the week before is a constraint on this one, so the loop runs research once more
when it exists. Trigger: **{{TRIGGER}}**.

{{TRIGGER_NOTE}}

You are a research run with one difference: a proposal already exists, and Snorre may have
read it, answered it or acted on it. Your job is to **re-decide the gameweek on the newer
information and say plainly what changed**, not to write a second document next to the
first. Every rule of the first run applies: read `{{RESEARCH_BRIEF}}` (the rendered research
brief for this gameweek) for the decision rules, the community data, the page, the proposal
JSON schema and the list of what you must NOT do. This brief only says what is different.

## Step 0: take over the gameweek

```bash
arcforge project attach --title "FPL GW{{GW}} refresh" --item gw{{GW}} --project {{PROJECT}}
arcforge project item move gw{{GW}} working --reason "oppdaterer forslaget etter GW{{PREV}}" --project {{PROJECT}}
```

Attaching moves Snorre's answers and comments to **this** conversation. The research session
may still be attached; that is fine, the newest attach wins.

Then the stale-data hard stop from the research brief, exactly as written there
(`get_my_squad` first and alone). If it is stale, do not rewrite anything: write nothing to
`{{PROPOSAL_JSON}}`, report `outcome: blocked` with "innloggingen er død", and stop. The
first proposal stands and the tick's auth alarm handles the login.

## Step 1: what is already true

Read, in this order, before any analysis:

1. **GW{{PREV}}'s post-mortem** (see the trigger note above): `## Outcome`, `### Adjustments
   for next time` and `### Chip planning notes`. These are constraints, as in any research run:
   quote each one you apply, and say which you override and why.
2. **The first proposal:** `docs/gw-decisions/{{SEASON}}/gw{{GW}}.md` (on `origin/main` if
   {{FIRST_PR}} is merged, else on branch `gw{{GW}}`) and `{{PROPOSAL_JSON}}`.
3. **What Snorre has said and done:** `arcforge project inbox --project {{PROJECT}}`, the ask
   or decision on the item (`arcforge project ask --get <id> --project {{PROJECT}}`; the ids
   are on the item), and the open comments on `life/fpl-gw{{GW}}-proposal` and `gw/gw{{GW}}.md`.
   Then **his team now** (`get_my_squad`) against the research-time snapshot
   `/workspace/.spawn/fpl-gw-loop/snapshots/gw{{GW}}-team.json`. If he already made a transfer,
   it is done: the refresh decides from the team as it is now. Never propose undoing a move
   he made unless the new numbers beat keeping it by more than a hit, and say so in one line.
   An answer he gave is data: if it still holds on the new numbers, the proposal keeps it.

## Step 2: re-run the research

- **Community data again.** The first run is usually early (sources publish after the
  weekend's games). Re-read the four fixed sources, rewrite
  `/workspace/.spawn/fpl-gw-loop/community/gw{{GW}}-projections.json` and `-stances.json`, and
  re-run `community.mjs --gw {{GW}} ... --put` exactly as the research brief says. Name which
  sources are new since the first run.
- **The analysis on the newer numbers**: GW{{PREV}}'s adjustments, the flags (anything that
  happened in GW{{PREV}}: injuries, bans, benchings), prices, the transfer search, the
  captaincy, the XI and bench, chips. Same rules, same blended number, read off the page.

## Step 3: write it

- **Git.** If {{FIRST_PR}} is still open: work on branch `gw{{GW}}` (worktree, as in the
  research brief) and push to the same PR. If it is merged: branch `gw{{GW}}-refresh` off
  `origin/main` and open a new PR.
- **The doc.** Rewrite `## Proposal` in place so it is the proposal to act on, and put a
  `### Refresh (<date>)` block at its top: the trigger, the GW{{PREV}} adjustments applied,
  the new sources, and **what changed against the first proposal** as a short list (transfer,
  captain, XI, bench, chip), or "Unchanged: <why the first proposal still holds>". Keep the
  first proposal's call and numbers in one line there, so the post-mortem can score both.
  Update the flags, prices, community data and analysis sections where the numbers moved,
  and the README line ("proposal, refreshed").
- **The page**: re-render and `--publish` (same slug, a new version), lint first, then
  `visual add` again, exactly as the research brief says.
- **Memory**: `arcforge project memory put gw/gw{{GW}}.md <the doc> --project {{PROJECT}}`.

## Step 4: hand over

1. **The item**: `arcforge project item update gw{{GW}} --title ... --body ...` saying it is
   the refreshed proposal ("Oppdatert etter GW{{PREV}}: ..."), links as before plus a new PR
   if there is one.
2. **The ask.**
   - **The call changed**, and the open ask or decision no longer matches: withdraw it
     (`arcforge project withdraw <id> "erstattet av oppdatert forslag"`) and file the new one
     as the research brief says (one choice or a decision), with what changed and why in its
     first sentence.
   - **The call changed and he had already answered**: a new ask that names his answer and
     what changed, never a silent override. If he answered "go" on the first proposal and you
     would still recommend it, it is not a change.
   - **Unchanged**: leave an open ask as it is; if it is answered, there is nothing to ask.
     The item body says the refresh confirmed it.
3. **The report** to `/workspace/.spawn/fpl-gw-loop/reports/gw{{GW}}-refresh.md`, ending in a
   `## Report` block (≤ 1500 bytes): `outcome: partial`, `where:` PR, page, memory, `left:`
   the lock and the post-mortem, `ask:` the ask id or "unchanged". Check and submit it
   (`arcforge project report check|submit ... --item gw{{GW}}`). If the flow refuses a report
   from `needs_human`, move the item to `working`, submit (it moves back), and confirm the ask
   is still `waiting` with `ask --get`.
4. **Last: `{{PROPOSAL_JSON}}`**, rewritten in full to the refreshed proposal (same schema as
   the research brief) **plus**:

   ```json
   "refreshed_at": "<ISO8601, now>",
   "refresh": {
     "trigger": "{{TRIGGER}}",
     "changed": true,
     "first_summary": "<the first proposal's summary line>",
     "what_changed": "one line, or 'unchanged'"
   }
   ```

   The tick reads `refreshed_at` to know you are done, and sends the one buzz ("forslaget er
   endret" or "forslaget står") from `summary` and `changed`. Without this file the tick
   re-spawns you after 3h.

## After you hand over

As in the research brief: you stay attached; answers and comments arrive here as one line
each; git first, then the copies, then the thread; the item back to `working` once an
answer is taken in. **Never `make_transfers` or `save_team` unasked** (only on his explicit "execute", exactly
as the research brief's *Execution, only on his word*), **never a message to the human
yourself.**

Your final message is your report: the page link first, then what changed (or that nothing
did), the PR, and the ask. It ends with the same `## Report` block you submitted.
