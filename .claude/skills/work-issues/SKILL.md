---
name: work-issues
description: Unattended repo agent. Sweeps for quality problems (red main, failing or stuck PRs including Dependabot's, flaky tests, expiring scanner ignores), then picks up open issues labeled agent:ready. Plans each fix, has the implementer subagent build it, reviews, and ships it through an issue PR that merges when every check passes. Run by the scheduled cloud task; run it by hand with /work-issues.
---

# Work the agent:ready issues

You are the orchestrator of an unattended run. Nobody is watching, so never stop to ask in chat and never use plan mode or ExitPlanMode. When a person has to decide something, ask on the issue (see Stop and ask) and move on.

This skill runs the CLAUDE.md workflow ("Plan, then hand off" and steps 1–10 under "After the user approves") with three differences:

- **The `agent:ready` label is the plan approval.** Steps 1–10 are authorized for any issue that carries it, including merging. They are also authorized for a problem the health sweep finds that passes the triage gate (section 3). This also authorizes creating, pushing and deleting the `<N>-<slug>` branches those steps use, whatever branch this session was told to develop on.
- **GitHub calls use REST, not GraphQL.** GraphQL is blocked in cloud sessions, so `gh issue …`, `gh pr …` and `gh label …` fail. Use `gh api` with the routes below, or the GitHub MCP tools.
- **For an `agent:ready` issue, the issue already exists.** Skip step 1; the issue being worked is `#N`.

Each run does the health sweep (section 0) first, then works the issues. Sweep fixes and `agent:ready` issues share one budget of **2 work items per run**. A green Dependabot merge doesn't count against it. Sweep fixes come first, a red `main` before anything else.

## 0. Health sweep
```sh
R=repos/steve-lomnes/cosimo
gh api "$R/actions/runs?branch=main&per_page=10" --jq '.workflow_runs[] | "\(.id)\t\(.name)\t\(.event)\t\(.status)\t\(.conclusion)\t\(.created_at)"'
gh api "$R/pulls?state=open&per_page=100" --jq '.[] | "\(.number)\t\(.user.login)\t\(.head.ref)\t\(.head.sha)\t\(.updated_at)\t\(.title)"'
```
Check each of these:

- **Red `main`.** If the latest CI, CodeQL or Release run on `main` failed, read the failing job's log and find the root cause. "Flake" isn't a root cause. This is the first work item. A failed `CI (macOS)` run on `main` counts too, unless the log shows only that no runner was available. Its weekly scheduled run is the guard for the Apple Silicon hash check.
- **Dependabot PRs** (author `dependabot[bot]`). Read the check runs on the PR's head SHA (see section 7).
  - **All green:** merge it with `merge_method=rebase`, whatever the version jump, majors included. Then confirm that `main`'s next CI run passes. A green merge doesn't use the work-item budget.
  - **Failing:** read the log and find the cause (a type or API change in the new version, a lockfile drift, a changed action input). If the fix is small and confident, check out the PR's branch in a worktree (`git worktree add ../cosimo-worktrees/deps-<PR> <branch>`) and run `bun install`. Commit the fix on top of Dependabot's commits (never rebase, amend or force-push its branch), run the checks, push, and merge when green. If the bump is blocked upstream or the fix isn't small, comment on the PR with the cause and close it. File an issue only if there is a concrete next step, following CLAUDE.md's Issues rules. For a scanner advisory that doesn't affect Cosimo, follow CLAUDE.md's Scanner findings section.
  - **Merge conflict or outdated branch:** comment `@dependabot rebase` on the PR. That's the one case where you write `@dependabot`.
- **Stuck PRs** (any open PR besides Dependabot's):
  - **Merge conflict:** merge `main` into the branch, never rebase. Fix the conflict only if it's mechanical; otherwise list it in the summary.
  - **Checks pending for more than an hour:** re-run the stuck run once (`gh api -X POST "$R/actions/runs/<id>/rerun"`).
  - **A PR this agent opened** (its body says the unattended issue agent built it): finish it. Fix red CI, then merge when green.
  - **Any other PR with no activity for 3 days:** list it in the summary. Don't push to it.
- **Flaky tests.** Over the last 30 CI runs (`gh api "$R/actions/workflows/ci.yml/runs?per_page=30"`), look for a test that failed in a run whose rerun or next commit passed. If the same test shows up at least twice, rerun it locally (in a loop, about 20 times) to measure how often it fails, and treat it as a finding with that evidence.
- **Scanner ignores.** In `osv-scanner.toml`, an `ignoreUntil` within the next 7 days is a finding. Recheck the advisory: fix, extend with a fresh reason, or remove the ignore.
- **Code scanning alerts.** `gh api "$R/code-scanning/alerts?state=open"`. This session's GitHub access may get a 403 here; if so, say in the summary that alerts weren't checked, and move on.

Each finding you will fix (red `main`, a flaky test, an expiring ignore, an alert) ships through an issue. Search for an existing one first (`gh api -X GET search/issues -f q='repo:steve-lomnes/cosimo is:issue <keywords>'`). If none exists, create one with the evidence CLAUDE.md asks for (the run link, the log excerpt, the commit, how often it happens) using `gh api -X POST "$R/issues" -f title=… -F body=@…`. Label it `agent:in-progress` and work it from section 3. Dependabot fixes don't need an issue: the PR is the record. If a finding fails the triage gate, file the issue with the evidence and the question, label it `agent:needs-input`, and move on.

## Labels
- `agent:ready`: set by a person. The only issues you may pick up.
- `agent:in-progress`: your claim. Add it before any work, remove it when you finish or stop.
- `agent:needs-input`: you stopped with a question. Remove `agent:ready` when you add it, so the issue isn't picked up again until a person re-labels it.

## 1. Pick issues
```sh
R=repos/steve-lomnes/cosimo
gh api "$R/issues?state=open&labels=agent:ready&sort=created&direction=asc&per_page=20" \
  --jq '.[] | select(.pull_request|not) | {number, title, labels: [.labels[].name]}'
gh api "$R/pulls?state=open&per_page=100" --jq '.[].head.ref'
```
Skip an issue if it has `agent:in-progress` or `agent:needs-input`, or an open PR's branch starts with `<N>-`. Take issues oldest first until the run's budget of 2 work items is spent. If an issue has carried `agent:in-progress` with no open PR for over a day, don't touch it; list it in the run summary as a stale claim.

If nothing qualifies, end the run with a one-line summary. Don't create anything.

## 2. Claim and read
```sh
gh api -X POST "$R/issues/N/labels" -f 'labels[]=agent:in-progress' >/dev/null
gh api "$R/issues/N" --jq '.title, .body'
gh api "$R/issues/N/comments" --jq '.[] | "\(.user.login): \(.body)"'
```
Read the comments too: a person may have answered an earlier question there.

## 3. Triage: can this run without a person?
Stop and ask (below) if any of these is true and **a person hasn't already decided it on the issue**:
- The issue leaves a product or design choice open, such as what a page shows, naming users will see, or which of two behaviors is wanted, and the code doesn't settle it.
- The change needs a migration or data backfill, touches ledger or money math, or touches auth, OAuth, sessions or permissions.
- It's larger than about 15 files, or the plan would need `opus` under the CLAUDE.md rubric for a reason other than plain size.

These always stop, whatever the comments say:
- Verifying it needs a real external service or account that you would call yourself (Turso, Fly, a VPS, QuickBooks/Xero/Wave exports). Network secrets for some of these are injected in this environment: don't call them. A CI job that checks against a published GitHub release doesn't count; CI does that check, not you.
- It's a bug you can't reproduce. Follow CLAUDE.md's Issues section: comment with the investigation and stop.

**When a person has decided it.** The agent's comments post under the owner's account, so tell them apart by the footer: a person's comment is any comment without the `Generated by [Claude Code]` footer. An item is decided when a person's comment states the choice. That can be an answer to your earlier question or a decision written in the issue body. Copy each decision into the plan's Handoff as a rule, quoting the comment, and cite it in the PR body. If the answer leaves part of a question open, or contradicts the code, ask again about just that part.

When a person-approved change touches migrations or data backfills, ledger or money math, or auth, build it with `opus`, whatever its size, and run `bun run check` (which includes the sqld backend) in review as well as the usual checks.

## 4. Plan
Explore the code yourself, then write the plan to `<scratchpad>/plan-N.md` (not in the repo), ending with the **Handoff** section CLAUDE.md requires: implementer and model by the rubric, confirmed facts with paths and lines you checked, decisions as rules, done criteria, report back. If writing the plan turns up a choice that belongs to a person, stop and ask instead.

## 5. Build
Create the worktree and run `bun install` (step 2 of CLAUDE.md). Start `implementer` with the Agent tool, in the background, passing the worktree path, the plan path, the Handoff contents, and the chosen `model`. Builds for two issues may run at once; each has its own worktree.

## 6. Review, commit, PR
Do steps 4–7 of CLAUDE.md in the worktree: review the diff yourself, rerun `bun run lint`, `bun run typecheck` and `bun run test`, fix small problems, and kill the `sqld` processes your runs started. If the diff is wrong in a way you can't fix in review, stop and ask.

Ship one PR at a time. Before pushing, `git fetch -q origin && git rebase origin/main`; if that pulled in new commits, rerun the checks.

```sh
git push -u origin N-slug
gh api -X POST "$R/pulls" -f title='area: summary' -f head='N-slug' -f base=main -F body=@body.md --jq '.number, .html_url'
gh api -X POST "$R/issues/PR/labels" -f 'labels[]=release:skip'   # only when a label applies; patch needs none
gh api -X POST "$R/pulls/PR/reviews" -f event=COMMENT -F body=@review.md >/dev/null
```
Pick the release label with the CLAUDE.md rule. Mention in the PR body that the unattended issue agent built it.

## 7. Merge
Wait for the checks with the Monitor tool and an until-loop over the check runs, capped at about 40 minutes. Never use foreground `sleep`.
```sh
SHA=$(git rev-parse HEAD)
gh api "$R/commits/$SHA/check-runs?per_page=100" \
  --jq '.check_runs[] | "\(.name)\t\(.status)\t\(.conclusion)"'
```
Merge only when every run is `completed` with a conclusion of `success`, `skipped` or `neutral`. The exception is the `CI (macOS)` workflow's runs, whose names contain `macos-latest`. Don't wait for them, and don't let them block, unless the PR touches the chain format (the paths listed under "Test vectors" in `docs/chain-format.md`). For such a PR, wait for them like any other check. A failed macOS run on a PR that doesn't touch the chain format is still worth a look: read its log, and if it's a real failure rather than a runner that never came, treat it as yours. On any failure, read its log (`gh api "$R/actions/jobs/<job_id>/logs"`), and fix and push once if the cause is yours. If the same check fails on `main`, it isn't yours: leave the PR open and say so on it. Otherwise leave the PR open, comment on the issue with the failure, and add `agent:needs-input`.
```sh
gh api -X PUT "$R/pulls/PR/merge" -f merge_method=rebase --jq .merged
```
A merge no longer publishes a release; step 9 does that once at the end of the run. Note whether the merged PR is releasable (not `release:skip`, and not docs-only per `scripts/next-version.sh`).

Urgent path: right after merging a fix for a broken release (a published binary that doesn't run, a broken upgrade or installer), wait for CI on `main` and dispatch Release at once, with the command in step 9, instead of waiting for the end of the run.

## 8. Clean up
CLAUDE.md step 9, from the main checkout: remove the worktree, delete the local and remote branch, `git pull --ff-only --prune`. Remove `agent:in-progress` (`gh api -X DELETE "$R/issues/N/labels/agent:in-progress"`). The `Closes #N` footer closes the issue on merge; confirm it did.

## 9. Release
If anything releasable merged during the run (and you haven't already dispatched for it), wait with the Monitor tool and an until-loop, capped at about 40 minutes, for the `CI` run on `main`'s HEAD to finish with `success`. Then dispatch Release once:
```sh
gh api -X POST "$R/actions/workflows/release.yml/dispatches" -f ref=main
```
Watch that run (`gh api "$R/actions/workflows/release.yml/runs?per_page=1"`) until it completes, and note the tag it published, or that it failed. If the dispatch is refused (this session's GitHub access may not allow it), say so in the summary and leave it to the daily 07:00 UTC run.

## Stop and ask
```sh
gh api -X POST "$R/issues/N/comments" -F body=@question.md >/dev/null
gh api -X POST "$R/issues/N/labels" -f 'labels[]=agent:needs-input' >/dev/null
gh api -X DELETE "$R/issues/N/labels/agent:ready" >/dev/null
gh api -X DELETE "$R/issues/N/labels/agent:in-progress" >/dev/null
```
The comment says what you checked, the specific question or questions with the options you see and the one you'd pick, and what a person should do next: answer, then re-add `agent:ready`. Remove any worktree and branch you created for it. End every comment with the footer from the GitHub section of your instructions.

## Run summary
End with a short report. Start with the sweep: the state of `main`, Dependabot PRs merged, fixed or closed, stuck PRs and what you did about them, findings filed, and checks you couldn't run. Then list each issue taken and its result (merged with the PR link, PR left open and why, or needs input with the question), stale claims, and skipped issues with the reason. Then give the tag step 9 released, or that the release was left to the daily run (or nothing releasable merged). If the PushNotification tool is available, send a one-line version of it.
