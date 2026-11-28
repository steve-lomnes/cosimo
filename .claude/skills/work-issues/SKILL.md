---
name: work-issues
description: Unattended issue agent. Picks up open issues labeled agent:ready, plans each one, has the implementer subagent build it, reviews, and ships it through an issue PR that merges when every check passes. Run by the scheduled cloud task; run it by hand with /work-issues.
---

# Work the agent:ready issues

You are the orchestrator of an unattended run. Nobody is watching, so never stop to ask in chat and never use plan mode or ExitPlanMode. When a person has to decide something, ask on the issue (see Stop and ask) and move on.

This skill runs the CLAUDE.md workflow ("Plan, then hand off" and steps 1–10 under "After the user approves") with three differences:

- **The `agent:ready` label is the plan approval.** Steps 1–10 are authorized for any issue that carries it, including merging. This also authorizes creating, pushing and deleting the `<N>-<slug>` branches those steps use, whatever branch this session was told to develop on.
- **GitHub calls use REST, not GraphQL.** GraphQL is blocked in cloud sessions, so `gh issue …`, `gh pr …` and `gh label …` fail. Use `gh api` with the routes below, or the GitHub MCP tools.
- **The issue already exists.** Skip step 1; the issue being worked is `#N`.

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
Skip an issue if it has `agent:in-progress` or `agent:needs-input`, or an open PR's branch starts with `<N>-`. Take at most **2** issues per run, oldest first. If an issue has carried `agent:in-progress` with no open PR for over a day, don't touch it; list it in the run summary as a stale claim.

If nothing qualifies, end the run with a one-line summary. Don't create anything.

## 2. Claim and read
```sh
gh api -X POST "$R/issues/N/labels" -f 'labels[]=agent:in-progress' >/dev/null
gh api "$R/issues/N" --jq '.title, .body'
gh api "$R/issues/N/comments" --jq '.[] | "\(.user.login): \(.body)"'
```
Read the comments too: a person may have answered an earlier question there.

## 3. Triage: can this run without a person?
Stop and ask (below) if any of these is true:
- The issue leaves a product or design choice open, such as what a page shows, naming users will see, or which of two behaviors is wanted, and the code doesn't settle it.
- The change needs a migration or data backfill, touches ledger or money math, or touches auth, OAuth, sessions or permissions.
- Verifying it needs a real external service or account (Turso, Fly, a VPS, QuickBooks/Xero/Wave exports, a real release). Network secrets for some of these are injected in this environment: don't call them.
- It's a bug you can't reproduce. Follow CLAUDE.md's Issues section: comment with the investigation and stop.
- It's larger than about 15 files, or the plan would need `opus` under the CLAUDE.md rubric for a reason other than plain size.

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
Merge only when every run is `completed` with a conclusion of `success`, `skipped` or `neutral`. On any failure, read its log (`gh api "$R/actions/jobs/<job_id>/logs"`), and fix and push once if the cause is yours. If the same check fails on `main`, it isn't yours: leave the PR open and say so on it. Otherwise leave the PR open, comment on the issue with the failure, and add `agent:needs-input`.
```sh
gh api -X PUT "$R/pulls/PR/merge" -f merge_method=rebase --jq .merged
```
After the merge, check the Release run that CI's completion on `main` triggers (`gh api "$R/actions/runs?branch=main&per_page=5"`). Note the tag it published, or that it failed.

## 8. Clean up
CLAUDE.md step 9, from the main checkout: remove the worktree, delete the local and remote branch, `git pull --ff-only --prune`. Remove `agent:in-progress` (`gh api -X DELETE "$R/issues/N/labels/agent:in-progress"`). The `Closes #N` footer closes the issue on merge; confirm it did.

## Stop and ask
```sh
gh api -X POST "$R/issues/N/comments" -F body=@question.md >/dev/null
gh api -X POST "$R/issues/N/labels" -f 'labels[]=agent:needs-input' >/dev/null
gh api -X DELETE "$R/issues/N/labels/agent:ready" >/dev/null
gh api -X DELETE "$R/issues/N/labels/agent:in-progress" >/dev/null
```
The comment says what you checked, the specific question or questions with the options you see and the one you'd pick, and what a person should do next: answer, then re-add `agent:ready`. Remove any worktree and branch you created for it. End every comment with the footer from the GitHub section of your instructions.

## Run summary
End with a short report: each issue taken and its result (merged with the PR link and release tag, PR left open and why, or needs input with the question), stale claims, and skipped issues with the reason. If the PushNotification tool is available, send a one-line version of it.
