# AGENTS.md

Guidance for human and AI contributors working in this repository.

This codebase is yours: what it's for and how it's built are your call, and you'll keep building on it.
The invariants and rules below record what has been decided so far. If you think one of them is wrong, say so and propose the change; do not work around it.

## 1. Purpose

Paperclip is a control plane for AI-agent companies.
The code and its tests are the source of truth for current behavior.
The focused docs under `doc/` are background. They can be out of date, so do not treat them as requirements when they disagree with the code or with the task.

## 2. Read This First

Read the doc that matches your change before you start:

| Your change touches | Read |
| --- | --- |
| Product behavior or scope | `doc/GOAL.md`, `doc/PRODUCT.md` |
| Setup, commands, testing, worktrees | `doc/DEVELOPING.md` |
| Schema, migrations, DB clients | `doc/DATABASE.md` |
| An Apps catalog connection | `doc/connections/CONNECTOR-PLAYBOOK.md` (the canonical connection authoring runbook) |
| Anything under `ui/` | `DESIGN.md` |

### Scoped repository rules

`rules/*.mdc` holds the architecture rules that reviewers apply to a pull
request. Each file starts with a short header: `description` is a one-sentence
summary of the rule, `globs` lists the files it covers, and `alwaysApply: true`
means it covers the whole repository.

You do not need to read the rule bodies before every change. List the headers to
see which rules exist and what each one asks for:

```sh
grep -E '^(description|globs|alwaysApply):' rules/*.mdc
```

Write the change so that it satisfies the descriptions of the rules that cover
your files. Read the full body of a rule only in these cases:

- You are making a design decision in the area the rule covers, such as adding a
  module, a background worker, or persisted state.
- The description does not tell you whether your change complies.
- A reviewer cites the rule.

These rules supplement this file and any applicable nested `AGENTS.md`
instructions. See [`rules/README.md`](rules/README.md) for rule authoring and
Greptile setup.

## 3. Repo Map

- `server/`: Express REST API and orchestration services
- `ui/`: React + Vite board UI
- `packages/db/`: Drizzle schema, migrations, DB clients
- `packages/shared/`: shared types, constants, validators, API path constants
- `packages/adapters/`: agent adapter implementations (Claude, Codex, Cursor, etc.)
- `packages/adapter-utils/`: shared adapter utilities
- `packages/plugins/`: plugin system packages
- `packages/skills-catalog/`: app-shipped skills catalog (`@paperclipai/skills-catalog`)
- `packages/teams-catalog/`: app-shipped teams catalog (`@paperclipai/teams-catalog`)
- `cli/`: `paperclipai` CLI package (published bin, agent-facing commands)
- `skills/`: Paperclip runtime/operational skills (not part of the app catalog)
- `doc/`: operational and product docs
- `doc/plans/`: dated repo plan docs, named `YYYY-MM-DD-slug.md`. A plan for a Paperclip issue goes in the issue's `plan` document instead.
- `rules/`: scoped repository rules (see section 2)

## 4. Dev Setup

```sh
node scripts/agent-preflight.mjs   # prepare a new or updated worktree
pnpm dev                           # API and UI at http://localhost:3100
```

For JavaScript-only work, use `node scripts/agent-preflight.mjs --deps-only` to skip the Rust and Runner builds.
Leave `DATABASE_URL` unset to use the embedded database. See "Agent worktree
preflight", "Start Dev", "Quick Health Checks", and "Database in Dev" in
`doc/DEVELOPING.md`.

## 5. Core Engineering Rules

1. **Keep changes company-scoped.**
   Every domain entity should be scoped to a company and company boundaries must be enforced in routes/services. The few instance-wide exceptions are listed in [`rules/company-scope-exceptions.mdc`](rules/company-scope-exceptions.mdc). Do not add another without adding it to that list.

2. **Keep contracts synchronized.**
   If you change schema/API behavior, update all impacted layers:
   - `packages/db` schema and exports
   - `packages/shared` types/constants/validators
   - `server` routes/services
   - `ui` API clients and pages

3. **Preserve control-plane invariants.**
   - Single-assignee task model
   - Atomic issue checkout semantics
   - Approval gates for governed actions
   - Budget hard-stop auto-pause behavior
   - Activity logging for mutating actions

4. **Keep behavior with its owning module.**
   Provider protocols, payload parsing, and feature-specific sequencing belong to the module that owns them. Shared code uses narrow, normalized contracts. Explain any substantive change outside the owning module. See [`rules/module-boundaries.mdc`](rules/module-boundaries.mdc).

5. **Keep deployment policy out of Core.**
   Do not hardcode Cloud allowlists, provider choices, or deployment-specific
   defaults here. Core provides generic, documented configuration mechanisms;
   the deployment repository supplies and owns its policy. Changing a Cloud
   policy must not require a Core code change. See
   [harness availability](doc/harness-availability.md) for an example contract.

## 6. Database Changes

Follow "Schema change workflow" in `doc/DATABASE.md`: edit the schema, run
`pnpm db:generate`, then typecheck.

## 7. Verification Before Hand-off

Run the smallest check that proves the change. The default local and agent path is:

```sh
pnpm verify
```

This selects affected Vitest files with the same conservative dependency policy
as CI. It includes committed, staged, unstaged, and untracked changes against the
merge base with local `origin/master` (or `master`), and it reuses passing checks
whose inputs are unchanged. Use `--base <ref>` for another base, `--explain` to
inspect the selection, and `--no-cache` for fresh execution. See "Incremental
local verification" in `doc/DEVELOPING.md` for how reuse and invalidation work.

Follow these rules:

- **Exit 2 means the change needs broader verification.** Run focused checks and
  let required CI supply that coverage, or explicitly use `pnpm verify --full`
  for the full local Vitest suite. Do not automatically follow exit 2 with a full
  local run.
- **Do not default to repo-wide checks.** Do not run repo-wide typecheck, build,
  or test on every heartbeat when a narrower check is enough to prove the change.
  Use the broad checks below only when they resolve an actual remaining gap, such
  as a local platform fault or explicit full-suite qualification.
- **Browser suites stay opt-in.** Run `pnpm test:e2e` and
  `pnpm test:release-smoke` only when your change touches them or when you are
  explicitly verifying CI/release flows.
- **CI covers the final revision.** For a PR-ready handoff, run the relevant local
  checks and require the applicable CI typecheck, build, and test checks to pass
  for the final tested revision. Record their scope, revision, environment, and
  result links. Fresh CI can supply broad coverage; do not duplicate a full local
  run merely to prepare a PR, resume a chat, or repeat unchanged passing
  verification. A selected local pass does not replace required CI, release
  qualification, browser acceptance, or a local/platform-specific regression.
- **Evidence expires.** After edits or a rebase, rerun affected checks and
  invalidate evidence whose inputs or required coverage changed. Failed or
  interrupted attempts are never passes.
- **Report gaps.** If anything cannot be run, explicitly report what was not run
  and why.
- **Attach deliverables.** When you work a Paperclip issue and produce a file for
  the user to inspect, attach it as the `paperclip` skill and
  `doc/AGENT-ARTIFACTS.md` describe. A local filesystem path is not enough.

Broad local checks:

```sh
pnpm -r typecheck
pnpm test:run
pnpm build
```

`pnpm test` and `pnpm test:run` run the full suite. If memory is limited, use
`node scripts/typecheck-low-memory.mjs` instead of `pnpm -r typecheck`. See
"Typecheck memory" in `doc/test-infrastructure.md`.

### Maps and Storybook

The [feature map](maps/feature-map/README.md) and the sibling
[agent access map](maps/agent-access-map/README.md) are optional references for
user entry points, agent entry points, permission boundaries, verification
recipes, and coverage gaps. They record coverage scope, not proof that a live
journey passed. Routine fixes, polish, refactors, and test changes do not require
map updates. When you do edit a map, follow
[the feature-map scope rule](rules/feature-map-scope.mdc) and
[the map contract](maps/README.md), then run `node scripts/check-maps.mjs`.

After story or recipe changes, update the affected source annotations or recipe
and run `node scripts/storybook-catalog.mjs`. Indexes are generated and ignored;
never commit them. See the [Storybook feature catalog](maps/storybook-map/README.md)
for the full workflow. Structural checks are not production acceptance.

## 8. API and Auth

Every route under `server/src/routes/` that reads or writes company data checks
company access and actor permissions, logs mutations to the activity log, and
returns consistent HTTP errors. See [`rules/api-route-expectations.mdc`](rules/api-route-expectations.mdc).

## 9. UI Expectations

- Keep routes and nav aligned with available API surface
- Use company selection context for company-scoped pages
- Surface failures clearly; do not silently ignore API errors
- Follow `DESIGN.md` for every UI design decision, including the token-only rule and form footers.

## 10. Fixing a Bug

When you are asked to fix a bug, attempt to use test-driven development and prove the fix red-green:

1. Reproduce the error yourself.
2. Write a test that fails because of the bug.
3. Write the fix.
4. Run the test and confirm that it passes.
5. Verify that the fix worked: repeat the reproduction from step 1 and confirm that the error is gone.

## 11. Pull Requests

Fill in every section of [`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md), however you create the pull request. Do not write an ad-hoc body. See "PR Requirements" in `CONTRIBUTING.md` for the details and thinking-path examples.

## 12. Definition of Done

A change is done when all are true:

1. Behavior matches what the task asked for and preserves the invariants in section 5
2. Relevant local verification and required CI typecheck, test, and build checks pass for the final revision, with any acceptance or platform-specific gaps resolved (section 7)
3. Contracts are synced across db/shared/server/ui
4. Docs updated when behavior or commands change. `doc/DEVELOPING.md` holds setup, commands, and everyday workflow only, and `doc/DATABASE.md` holds database setup and the rules for every schema change. Put a note about how a subsystem behaves in that subsystem's doc (see "More documentation" in `doc/DEVELOPING.md`), or leave it in the PR description when the code and tests already say it.
5. PR description follows the [PR template](.github/PULL_REQUEST_TEMPLATE.md) with all sections filled in (including Model Used)

## Fork-wins rules (upstream sync guardrails)

This repo is the `frontbacklabs/paperclip` fork of `paperclipai/paperclip`,
merged from upstream periodically. The rules below record deliberate fork
divergences. **On every upstream merge and every review or edit touching these
areas, preserve them — do not silently adopt upstream's version.** When
upstream lands a feature that conflicts with a fork rule, gate or adapt the
feature rather than dropping the rule.

**Maintaining the rules:** whenever a change diverges the fork from upstream —
a fork-only fix, a deliberately different implementation, or behavior upstream
lacks — add or update a rule here in the same change. Name the symbols and
files, state *why* the divergence exists and what silently taking upstream's
version would break, and mark upstreamable divergences as candidates for
upstreaming. Give each rule a unique kebab-case slug id (2–5 words). Insert
new rules in alphabetical order by slug in both files. Never renumber rules
or reuse a slug. Every rule also needs a matching entry in
`fork-wins.manifest.json` in the same change, or the guard fails. When you
remove a rule, remove its manifest entry too. The first step after producing
an upstream merge or new-tag port is to run `node scripts/check-fork-wins.mjs`
on that result before opening the PR. The `fork-wins` job checks it on the PR.

Manifest literals are exact substrings. Use `{ "text": "...", "scope": "name" }`
to restrict a literal to a function. The guard uses declaration and
indentation boundaries, not a JavaScript parser; keep scoped declarations in
the usual multiline form. Test names use the exact quoted title in the
source, including the title template for parameterized tests. The guard
checks that these artifacts exist; it does not run the regression suites.

Treat these entries as interim overrides, not permanent forks: keep the fork
behavior only while upstream lacks an equivalent implementation. When upstream
ships its own implementation for the same issue, take upstream's version and
delete the rule instead of carrying a parallel fork divergence.

### `addressed-card-wakes`: A pending card starts its addressee's run, whoever owns the task and even while it is blocked.
`isVerifiedPendingAddresseeInteraction` in `server/src/services/pending-addressee-interaction.ts`
rereads the stored card and admits the run only while the card is pending, not dismissed, on
that task and addressed to that agent. The ownership gate and the retry dependency gate in
`server/src/modules/run-dispatch/adapters/postgres.ts`, and wake admission and queued-run claim
in `server/src/services/heartbeat/queue.ts`, all use it. `server/src/services/heartbeat/retries.ts`
keeps `interactionPendingWake` when a retry replaces the wake reason, and
`readAddressedInteractionWake` in `server/src/services/heartbeat/run-preparation.ts` reads it, so
the retry still says the task is someone else's. `cardAuthorityEnded` ends a saved resource-wait
exception with its card. The run never becomes the task's owner: `excludesNonOwnerCardRuns` keeps
it out of the fallback that picks an execution lock holder or cancels a former owner's retry. A
running run counts as a non-owner's only by its claim-time record (`cardRunClaimedByNonOwner`), so
a new owner still waits for the former owner's run. The final dispatch gate reads the card again
(`recheckPendingCard`), so a card that closes during preparation starts no provider turn. Taking
upstream's version cancels these runs before they start, so cards addressed to an agent sit
unanswered. Regressions in `server/src/__tests__/heartbeat-dependency-scheduling.test.ts`,
`server/src/__tests__/heartbeat-execution-configuration.test.ts` and
`server/src/__tests__/heartbeat-addressed-interaction-wake.test.ts`. Candidate for upstreaming.

### `agent-lifecycle-stop-proof`: Release stopped legacy runs and identify pending operations.
In `server/src/services/agent-execution-stop.ts`, keep lease, controller, process and
remote receipt checks before the historical Hermes terminal proof. Preserve
the settled no-proof path via `!await runUsedConversationAdapter(db, run)`.
In `settled-legacy-preparation-stop-proof.ts`, keep the bootstrap settlement
receipt from paperclipai/paperclip#22671 and the settled Claude repair suppression
gate. Both require clean resources and no evidence of execution. The host can
log skill mentions before the gate returns without dispatch, so
`isSettledSuppressedRepair` accepts nonzero `lastOutputSeq` while retaining
the execution-started event check. Regression in
`server/src/modules/agent-lifecycle/__tests__/settled-legacy-preparation-stop.test.ts`
"finishes %s after logged repair suppression unless execution started". The lifecycle
worker in `server/src/modules/agent-lifecycle/application/worker.ts` reports host
and plugin blockers on change and sparse passes. Include the blocking run ID.
Taking upstream would strand pauses and terminations without diagnostics.
Tightening the existing no-proof path would block historical cancellations.
Candidate for upstreaming.

### `chat-blocked-task-wakes`: Linked people's chat messages wake the assignee of a dependency-blocked task.
`isVerifiedDependencyChatMessage` in `server/src/services/chat-dependency-wake.ts` admits a
saved, processed inbound chat message from a linked person at each dependency gate: wake
admission and queued-run claim in `server/src/services/heartbeat/queue.ts`, and the retry gate
in `server/src/modules/run-dispatch/adapters/postgres.ts`. The run keeps
`dependencyBlockedInteraction`, so the assignee can answer or triage while blocked work stays
blocked. Do not add the chat wake reason to `ISSUE_TREE_CONTROL_INTERACTION_WAKE_REASONS`:
that set also lets a wake through a pause hold. Taking upstream's version saves the message
as a comment but skips its wake, so the sender gets no reply. Regression in
`server/src/__tests__/chat-channels/slack-blocked-task-wakes.integration.test.ts`.
Candidate for upstreaming.

### `chat-postsend-lock-order`: Chat publication commits lock endpoint before conversation and retry transient post-send conflicts.
_Formerly rule 10._
In `server/src/services/chat-channels/publications/worker.ts`, the provider-accepted publication commit must update `chatEndpoints.lastPublicationAt` before inserting the outbound `chatMessageLinks` row; `stageSlackFilePublicationSuccess` in `server/src/services/chat-channels/slack/file-receipts.ts` must keep the same endpoint-before-conversation lock order. The post-send commit in `worker.ts` must retry only PostgreSQL deadlock (`40P01`) and serialization (`40001`) failures, at most four total attempts with backoff, while other database errors still settle as `delivery_unknown`. Upstream PRs #17714 and #20249 are still unmerged in the v2026.1214.0 line. Without the lock order, inbound wakeup authorization and publication commits can deadlock after the provider accepts the message; without the bounded retry, one transient commit conflict leaves the accepted publication `delivery_unknown`, and that uncertainty blocks later Slack thread replies in the conversation. Regression coverage: `server/src/__tests__/chat-channels/slack-interactions-and-files.integration.test.ts` — "commits a run progress message while inbound wakeup authorization holds the endpoint", "commits a Slack file while inbound wakeup authorization holds the endpoint", and the three "retries the post-send commit of a provider-accepted publication" cases. Drop this rule once upstream merges and releases both fixes.

### `chat-child-completion-source`: A child-task completion keeps the chat source of the run it joins.
`mergeCoalescedContextSnapshot` in `server/src/services/heartbeat/run-preparation.ts` must keep
an existing `chat:*` source when an `issue.children_completed` wake for the same issue merges
into a live run. `shouldQueueFollowupForRunningIssueWake` in
`server/src/services/heartbeat/queue.ts` gives that completion its own follow-up run. Taking
upstream's version replaces the source, so `resolveChatRunPresentationAuthorizationReason` finds
no chat origin and the finished reply is saved but never sent to the chat thread. A wake for
another issue must not inherit the source. The follow-up run itself has no chat origin: its reply
stays on the task and is not sent to the thread. Sending it is a separate product change
(paperclipai/paperclip#27587). Ported from the closed upstream pull request
paperclipai/paperclip#16793. Regression coverage:
`server/src/__tests__/chat-channels/slack-blocked-task-wakes.integration.test.ts`,
`server/src/__tests__/chat-channels/slack-ingress-and-threads.integration.test.ts` and
`server/src/__tests__/heartbeat-dependency-scheduling.test.ts`. Candidate for upstreaming.

### `chat-mention-hold-release`: A waiting mention ends the hold on earlier unaddressed replies.
In a thread with no task, `processMessage` in `server/src/services/chat-channels.ts` holds an
unaddressed reply in case an older root mention is still on its way. The thread queue is strictly
in order, so the hold must end when `laterAddressedDeliveryIsWaiting` in
`server/src/services/chat-channels/inbound/conversation-queue.ts` finds an addressed message
behind the reply, and `ORPHAN_FOLLOW_UP_RETENTION_MS` must count from `receivedAt`. Taking
upstream's version makes a mention wait about one minute for each earlier reply. An addressed
message that sorts ahead of the reply is the late root: keep that order. Regression coverage:
`server/src/__tests__/chat-channels/slack-ingress-and-threads.integration.test.ts`. Candidate for
upstreaming.

### `chat-presend-retry`: Chat publication pre-send failures retry instead of delivery_unknown.
_Formerly rule 17._
Under `server/src/services/chat-channels/`, `processSelectedPublication` in
`publications/worker.ts` must report `not_started` through both failure
paths until `postSafePublication` starts. Keep ambiguous sends quarantined.
In `publication-replacement.ts`, `runOwnershipMilestoneSupersessionReason`
uses `retryTransientCommitConflict` from `transient-conflict-retry.ts` for
the snapshot only. Lock the issue FOR NO KEY UPDATE before the run FOR
UPDATE so run-start foreign key checks can take KEY SHARE.
Upstream paperclipai/paperclip#24124 is open. Taking upstream's version
can turn a pre-send deadlock into a delivery_unknown head that stalls
all later Slack replies in that thread. Candidate for upstreaming.
Regression tests in `server/src/__tests__/chat-channels/slack-interactions-and-files.integration.test.ts`:
"backs off before provider invocation when %s throws",
"keeps ambiguous Slack delivery unknown after provider invocation",
"retries a milestone snapshot after %s",
"propagates a non-transient milestone snapshot error immediately",
"allows issue key share while a milestone snapshot waits for the run".

### `decision-issue-transaction`: Execute decision-created issues on the decision transaction.
_Formerly rule 7._
In `server/src/services/decisions.ts`, the `create_issue` decision effect must pass the active transaction as the third argument to `svc.create`, use a transaction-scoped authorization service inside the effect transaction, and keep issue-create validation, workspace-resolution settings, and assignability reads on that executor. Silently taking upstream's current shape would construct or validate the child issue through the outer pool while the decision transaction holds interaction-policy row locks on its parent, recreating the same client-side self-deadlock class as routine dispatch. Regression coverage: `server/src/__tests__/decisions-service.test.ts` — "executes a create_issue effect without re-entering the connection pool" with a one-connection pool. Candidate for upstreaming; the v2026.1214.0 tag still has the outer-pool call.

### `deploy-release-tags`: Deploy branches track upstream release tags, never upstream master.
_Formerly rule 1._
The running instance (`paperclip.ren.so`) deploys upstream `v*` release builds, while fork `master` tracks upstream master and can be far ahead of any deployed tag. Fork fixes ship by cherry-picking onto the deployed tag on a branch named `deploy/<release-number>-fork.N` (for example `deploy/2026.1214.0-fork.1`), building `--target production` for `linux/amd64` with `PAPERCLIP_BUILD_COMMIT` set, pushing to ECR `frontbacklabs/paperclip:<release-number>-fork.N`, and bumping `paperclip_image_tag` in `ren-infra` + `terraform apply`. Never build a deploy image straight from `master`; upstream's own CI releases from tags, and the gap between master and the deployed release is not ours to ship.

### `dismissed-interaction-reminders`: Human-dismissed interaction reminders stay out of inbox and needs-you surfaces.
_Formerly rule 4._
`inboxVisibleIssueInteractionCondition` in `server/src/services/issue-question-context.ts` is the visibility predicate for `server/src/services/attention-source-lanes.ts` and `server/src/services/issue-participation.ts`; the blocked-inbox query in `server/src/services/issues.ts` carries it as a projection bit. It is intentionally narrower than `activeIssueInteractionCondition`: every row with `dismissedAt` leaves the reminders, while governed requests keep their execution gate and remain answerable on the task. The blocked inbox still reads those rows for graph liveness and applies the bit only when it builds reminder attention; filtering them out of the liveness input creates false missing-review-path warnings. `server/src/services/attention-source-lanes.ts` also excludes pending interaction rows left behind on done or cancelled tasks while the closed-issue sweep expires them. The v2026.1214.0 tag treats dismissal as deferral only for deferrable interactions, the blocked inbox does not apply that predicate, and attention labels those closed-task leftovers instead of hiding them, so taking those versions can resurrect dismissed or stale cards in Mine or Decisions. Candidate for upstreaming; if upstream ships equivalent inbox visibility without weakening execution gates, take upstream's version and drop this rule.

### `fork-wins-guard`: The fork-wins guard and its manifest stay in sync with these rules.
_Formerly rule 12._
Keep `scripts/check-fork-wins.mjs`, `fork-wins.manifest.json`,
`.github/workflows/fork-wins.yml`, and `scripts/check-fork-wins.test.mjs`
together. Prose-only rules did not stop upstream syncs from dropping fork
fixes. The guard must run without installing dependencies. This rule is
specific to the fork and is not a candidate for upstreaming.

### `hermes-billing-accounting`: Hermes gateway terminal and session usage preserve billing and cache-token accounting.
_Formerly rule 8._
`parseUsage`, `resolveRuntimeBilling`, and `extractModel` in `packages/adapters/hermes/src/gateway/server/execute.ts` must read Hermes terminal `usage.cache_read_tokens` / `usage.cache_write_tokens` and `runtime.provider` / `runtime.model`: subtract cache reads from Hermes' total prompt-token count, keep cache writes inside `inputTokens`, populate `cachedInputTokens` and `cacheWriteTokens`, prefer the runtime model over the `hermes-agent` placeholder, strip only a trailing context-window suffix for pricing while retaining `resultJson.model_raw`, classify the explicit Claude subscription route — or a route whose hyphen/underscore-delimited tokens include both `subscription` and `claude`/`anthropic` — as Anthropic `subscription_included`, classify direct `anthropic` / `openai` routes as `api`, and emit terminal usage with `usageBasis: "per_run"`. Unrecognized routes must keep provider `hermes_gateway` and unknown billing. When terminal runtime identity or cache tokens are incomplete, the adapter must best-effort read `GET /api/sessions/{session_id}`; `packages/adapters/hermes/src/gateway/server/session-usage.ts` treats Hermes session input/output/cache/reasoning counters as cumulative, and only a nonnegative same-session delta whose reconstructed prompt tokens (input+cache-read+cache-write) and output tokens exactly match the terminal run's per-run totals may populate per-run `cachedInputTokens` and `cacheWriteTokens`. First snapshots, rotated session ids, negative deltas, intervening shared-session work, stale counters, malformed responses, and fetch failures leave the split unknown while preserving successful run results. When the terminal payload lacks `session_id` but still needs this fallback, `execute.ts` must make one bounded `GET /v1/runs/{run_id}` with an abort timeout and use only the returned run-status record's `session_id` for the session-stats fetch. Hermes builds SSE `run.completed` from terminal output/usage/runtime fields only, while the pollable run-status record receives `session_id` at queue time, so SSE-ended runs otherwise skip the fallback silently. Resolution failure must preserve the terminal result and emit exactly one redacted stderr line. The adapter `sessionCodec` in `packages/adapters/hermes/src/gateway/server/index.ts` must persist the normalized `sessionUsageSnapshot`. `runtimeProvider` is a fork-only optional config field whose value feeds `resolveRuntimeBilling` only as fallback, while terminal `runtime.provider` and `runtime.model` win when present. Silently taking the upstream v2026.1214.0 adapter drops the Hermes runtime model and cache-token split, leaves usage on the transport provider with unknown billing, makes server cost accounting unknown/unpriced or charges cache reads as full-price input, and leaves SSE-ended runs unknown when their terminal event omits `session_id`; copying cumulative counters directly would multiply cost across every run in an issue-scoped Hermes session. Regression coverage: `packages/adapters/hermes/src/gateway/server/execute.test.ts` — "maps Hermes subscription runtime usage into Paperclip cache and billing fields", the session usage fallback tests, and "resolves the session id from run status when the SSE terminal omits it". Candidate for upstreaming.

### `hermes-issue-probes`: Hermes gateway probes only issue-strategy conversations before sending a fresh prompt.
_Formerly rule 18._
In `packages/adapters/hermes/src/gateway/server/execute.ts`,
`execute` calls `probeHermesConversation` only for the `"issue"` strategy
when Paperclip has no saved runtime session ID. Hermes
keys its conversation by the stable session key, so a Paperclip-side
reset does not reset the Hermes conversation. `buildInput` selects the
resumed prompt and omits both session handoffs when Hermes has retained
the issue conversation. Missing or inconclusive probes keep the full prompt.
The `"agent"`, `"run"`, and `"none"` strategies skip the probe and retain
upstream prompt behavior; agent-wide history is not proof that Hermes
received this issue's brief.
Taking upstream's runtime-ID-only check would send tens of MB per week
of duplicate wake prompts into live Hermes conversations. Regression
tests in `packages/adapters/hermes/src/gateway/server/execute.test.ts`:
"resumes a found Hermes conversation for the issue session key without saved runtime state",
"keeps the first issue brief in an agent-scoped conversation without saved runtime state",
"resumes an agent-scoped conversation with saved runtime state and keeps its session handoff",
"preserves the full prompt when the Hermes conversation returns 404",
"dispatches with the full prompt after a Hermes conversation probe %s",
"skips the Hermes conversation probe when the runtime session id is set",
"skips the Hermes conversation probe for the %s strategy and keeps the full prompt",
"classifies the Hermes conversation with end reason %s and %i messages as %s",
"reports Hermes conversation probe state %s in the terminal result and stdout",
"keeps a configured input override when the Hermes conversation is found".
Candidate for upstreaming; drop this rule when upstream adopts
equivalent conversation detection.

### `hermes-reply-20k-chars`: Hermes run replies keep up to 20,000 characters.
_Formerly rule 9._
`HERMES_RUN_SUMMARY_MAX_CHARS` and `sliceHermesRunSummary` in `packages/adapters/hermes/src/shared/run-summary.ts` are shared by `packages/adapters/hermes/src/gateway/server/execute.ts` and `packages/adapters/hermes/src/server/execute.ts`; both adapters must use the helper for final Hermes output/response summaries rather than upstream's 2,000 character literal. Upstream slices run summaries to 2,000 characters, which cuts agent replies mid-sentence in the issue thread because the summary becomes the reply comment. Taking upstream's version restores those truncated replies. Regression coverage: the summary-length tests in `packages/adapters/hermes/src/gateway/server/execute.test.ts` and `packages/adapters/hermes/src/server/execute.onspawn.test.ts`, covering a 5,000-character reply preserved at 5,000 characters, a 25,000-character reply capped at exactly 20,000 characters, and an emoji kept whole at the cutoff. Candidate for upstreaming; if upstream ships an equivalent shared cap, take upstream's version and drop this rule.

### `hermes-restart-continuation`: Continue Hermes gateway turns after a restart.
_Formerly rule 22._
In `packages/adapters/hermes/src/gateway/server/terminal-failure.ts`, `hasHermesGatewayTerminalStopProof`
accepts Hermes `create_run` with `remote_unavailable` as a failed start.
Lost event streams and polls cannot establish that the remote run stopped.
In `server/src/services/heartbeat/run-completion.ts`, `completeRun` resolves cancellation
evidence before classifying the stop and uses the bounded retry scheduler.
In `server/src/services/heartbeat/run-lifecycle.ts`, `mergeRunStopMetadataForAgent` requires
stop proof and uses `isUnexpectedHermesGatewayCancellation` from
`server/src/services/conversation-continuation.ts` to allow unexpected
provider cancellations without a server stop receipt. Preserve operator
stops and workspace holds. In `server/src/services/legacy-execution-recovery.ts`,
`terminalizeLegacyExecution` rechecks the locked row so `cancellationResultJson`
in `server/src/services/run-cancellation.ts` can discard a stale provider
grant when Stop wins. Taking upstream would strand these two restart
outcomes behind board Retry. Candidate for upstreaming. Regression tests
live in `packages/adapters/hermes/src/gateway/server/execute.test.ts` and
`server/src/services/heartbeat/run-completion.test.ts`.
Reject a stale create_run failure under the same lock when Stop owns
settlement, before transient retry scheduling.
Normalize `canceled` in gateway `execute.ts` (`mapFinalResultForTest`).
Treat gateway-reported operator Stops as expected provider cancellations.
Exclude top-level message output from operator Stop evidence.
A pending Stop fence outranks provider evidence. Recompute the grant for
each turn. For explicit retries, `isRetryableHermesCancellation` in
`conversation-continuation.ts` keeps `isExplicitContinuationRetryClaim`
(explicit-continuation-retry-claim.ts), wake-queue release (postgres.ts
and use-cases.ts), and `executeRunAttempt` (heartbeat.ts, using run-state.ts
execution evidence) aligned until cleanup. Otherwise the task loses its
claim before `admitExplicitContinuationRetry` in explicit-native-continuation.ts
can revalidate user authority. See server/src/services/explicit-native-continuation.test.ts.

### `hermes-stop-proof`: Hermes gateway adapter honors operator cancellation with provider stop proof.
_Formerly rule 11._
Company Emergency STOP must reach the registered Hermes adapter through the post-commit heartbeat cancellation hook. Keep the abort regression in `server/src/services/heartbeat/queue.test.ts` alongside the gateway stop-proof tests.
`execute` in `packages/adapters/hermes/src/gateway/server/execute.ts` must opt in with `ctx.onCancellationReady` before creating the remote run, return bootstrap cancellation without dispatch when the signal is already aborted, race `ctx.signal` with the terminal and timeout streams after `POST /v1/runs`, call `POST /v1/runs/{run_id}/stop` once when cancellation wins (retry once only after an explicit `409 unknown_execution` if GET reports `running`), and then use a bounded `GET /v1/runs/{run_id}` final-status read: `OPERATOR_STOP_GRACE_MS` only when `isOperatorStopAbort` identifies a Stop whose caller set `waitForSlowStop`, `STOP_GRACE_MS` for every other abort (any other Stop, a server shutdown, or a lost controller lease), and `ctx.settleSoonSignal` (a server shutdown, or a later Stop without `waitForSlowStop`) cuts a longer wait already running to `STOP_GRACE_MS`. A confirmed terminal gateway status is returned as `resultJson.status` with `run_id`, redacted `final_status`, and `executionCancellation.state:"acknowledged"` carrying `proof:"provider_api_stop_receipt"`; if the gateway never confirms terminal state the adapter must omit `status` and the acknowledgement rather than fabricate stop proof. Upstream ignores `ctx.signal` / `onCancellationReady` and stops only on timeout, so taking its version either leaves the remote Hermes run overlapping the replacement turn or leaves continuation blocked without physical proof. Regression coverage: the operator-cancellation tests in `packages/adapters/hermes/src/gateway/server/execute.test.ts` plus the queued-interrupt Hermes cases in `server/src/services/explicit-native-continuation.test.ts`. Candidate for upstreaming; if upstream ships an equivalent cancellation contract, take upstream's version and drop this rule.
When operator Stop, timeout or lost-run Stop encounters `unknown`, `stopRunAndFetchFinalStatus` uses
`pollStatus` to resolve it within the remaining grace period. Keep reading status during resolver backoff. Only a terminal
GET proves the stop. Taking upstream would leave Stop unconfirmed after a restart.
An operator abort during the deadline GET or lost-run Stop takes precedence
and reuses any in-flight Stop. Keep "honors operator cancellation during %s"
in `packages/adapters/hermes/src/gateway/server/execute.test.ts`.

### `hermes-unknown-recovery`: Resolve unknown gateway runs without replay.
In `packages/adapters/hermes/src/gateway/server/execute.ts`, `pollStatus`
serializes `resolveUnknown` with GETs. Send only the current admission and
generation. Back off POSTs only. Honor `Retry-After` across Stop and cap
late POSTs at half the remaining time. Keep polling at the normal interval and
reserve a final GET bounded to three seconds at the 60-second deadline.
A known status resets the window. If the final read fails or remains unknown,
attempt Stop within `STOP_GRACE_MS` before reporting loss without terminal
status or acknowledgement. Map terminal reads normally to preserve output
and the bounded retry for unexpected provider cancellation.
The company pause gate must also cover this retry. Keep
"blocks a lost Hermes run retry when Emergency STOP precedes scheduling"
in `server/src/services/heartbeat/run-completion.test.ts`.
During lost-run Stop grace, recover a completed reply from the event stream
when status stays unknown. Require a terminal GET before using cancellation
or failure to authorize another attempt.
Regressions in `packages/adapters/hermes/src/gateway/server/execute.test.ts`
"delivers saved output during resolver backoff before the deadline",
"accepts %s on the unknown deadline GET",
"uses a shortened resolver budget when a retry becomes due just before the deadline",
"honors Retry-After across lost-run Stop while continuing status reads",
"attempts Stop once before reporting a lost run without proof",
"requires terminal GET proof before retrying a cancellation streamed during lost-run Stop",
"keeps the terminal event during lost-run Stop grace when status stays unknown",
"keeps completed output after Stop when the deadline GET fails" and
"bounds a hung deadline GET before lost-run Stop". In
`server/src/services/heartbeat/run-completion.test.ts` keep
"retries once when lost-run Stop resolves to a Hermes cancellation".
Taking upstream would let an unknown run block later turns until timeout.
Candidate for upstreaming.

### `interaction-card-bluf`: Agent-authored person-addressed interaction cards must open with the BLUF.
_Formerly rule 13._
`server/src/services/card-bluf.ts` owns the pure `hasCardBluf` /
`hasRequiredCardBluf` gate and the `card_bluf_required` message. The
`POST /issues/:id/interactions` call site in `server/src/routes/issues.ts`
rejects agent-created `request_confirmation`, `request_checkbox_confirmation`,
`ask_user_questions`, and `request_item_verdicts` cards whose effective
`addresseeUserId` is non-empty unless `detailsMarkdown` (or
`questionSet.description` for questions) opens with LOE, Task, Need from you,
and Why. Agent-controlled service ingresses opt into the same gate through
`enforceCardBluf` in `server/src/services/issue-thread-interactions.ts`:
the same POST route's service call,
`server/src/services/plugin-host-services.ts` when `authorAgentId` is set,
`server/src/services/native-runtime/paperclip-runner-tool-authority.ts`
(`request_human_input`). Native provider-elicitation projection and its
durable fallback stay outside the gate because Codex question sets cannot
carry a form description, so enforcement there rejects every such question.
The gate includes the service's server-owned chat-recipient default. Agents
must open human inbox cards with the BLUF, and clients kept skipping it, so
the fork enforces it server-side. Board users, agent-addressed or
unaddressed cards, non-card kinds, and server-owned card builders (tool/secret/OAuth/plan/
onboarding/status-decision cards) stay outside the gate. Taking upstream's
versions of these files removes the 422 `card_bluf_required` rejection and
lets agents post non-BLUF cards into a person's Inbox again. Regression
coverage: `server/src/services/card-bluf.test.ts`,
`server/src/__tests__/issue-thread-interaction-routes.test.ts`,
`server/src/__tests__/issue-thread-interactions-service.test.ts`,
`server/src/__tests__/agent-interaction-mutations.test.ts`,
`server/src/services/native-runtime/paperclip-runner-tool-authority.test.ts`,
and `server/src/services/native-runtime/paperclip-control-plane-port.test.ts`.
Not an upstreaming candidate in this exact form because the remediation names
the fork's card.py BLUF contract.

### `merge-event-settlement`: Signed GitHub merge deliveries withdraw targeted cards after dispatch.
In `server/src/services/routines.ts`, keep the configured github_hmac trigger
gate and call `settleMergeCards` only after the webhook run commits. Keep strict
custom stack keys in `server/src/services/github-merge-cards.ts`, the internal
review withdrawal actor in `server/src/services/issue-thread-interactions.ts`,
and the shared wake path in `server/src/services/issue-interaction-continuation.ts`.
Taking upstream would leave cards pending until an agent starts. The separate
wording sweep records approvals. This relay contract is fork-specific.
Regression tests in `server/src/__tests__/routines-e2e.test.ts`:
"withdraws a signed merge card as the system and queues its owner alongside routine dispatch",
"settles concurrent stack deliveries exactly once after both commits",
"restricts review verdict withdrawal to the internal merge actor and excludes the wording sweep",
"isolates a failed card and retries the recorded delivery without a second dispatch or wake".

### `oauth-reconsent-refresh`: OAuth reconsent resets the default organization grant's refresh lifecycle.
_Formerly rule 5._
`providerTenantWithOauth` in `ensureDefaultOrganizationGrant` (`server/src/services/tool-access/connections/organization-grant.ts`) drops `refreshLease`, `accessTokenExpiresAt` and `refreshedAt` from the carried-over grant `oauth` before writing consent provenance; every other grant `oauth` field is kept. `oauthGrantExpiresAtMs` (`server/src/services/tool-access/oauth/client-settings.ts`) prefers the grant's `accessTokenExpiresAt` over the connection's, and `acquireOAuthGrantRefreshLease` (`server/src/services/tool-access/oauth/refresh-leases.ts`) rejects an expired lease with `oauth_refresh_outcome_unknown` (422). Carrying either forward makes the fresh reconnect token look expired or its refresh unfinished forever, so reconnect, the only user-facing recovery after an interrupted refresh, can never repair the connection. The v2026.1214.0 tag still spreads `current?.oauth` unfiltered. Regression test: "reconnecting organization OAuth drops stale refresh lease state before token use" in `server/src/__tests__/tool-access-oauth-protocol.integration.test.ts`. Taking upstream's version reintroduces the permanent 422. Candidate for upstreaming; if upstream ships an equivalent reset of grant refresh state on reconsent, take upstream's version and drop this rule.

### `pr-reference-links`: Agent-authored bare frontbacklabs PR references are stored as markdown links.
_Formerly rule 14._
`autolinkPrRefs` and `autolinkPrRefsForAgent` in
`server/src/services/pr-ref-autolink.ts` are the fork-owned markdown-aware,
idempotent rewrite for bare `<repo>#<n>` references. The shared comment
writer `insertIssueComment` in `server/src/services/issue-comment-writes.ts`
must apply it whenever `authorAgentId` is set and `authorUserId` is empty;
direct headless comment writers that bypass that writer in
`server/src/routes/headless-channels-schemas.ts`,
`server/src/services/headless-comment-group-commit.ts`,
`server/src/services/headless-events-schedules-interactions.ts`,
`server/src/services/headless-task-dependencies.ts`,
`server/src/services/headless-task-queue.ts`, and
`server/src/services/headless-task-workflows.ts` must apply the same helper.
`sendAgentChatMessage` in `server/src/services/agent-chat-messages.ts`
supplies its 20,000-character validator cap so the expanded form falls back
to the original text instead of crossing that limit. `issueService.create`
and `issueService.update` in `server/src/services/issues.ts` apply it to
agent-attributed descriptions. The same rule applies in the direct headless
issue writers `server/src/services/headless-post-group-commit.ts`,
`server/src/services/headless-labels-batch.ts`,
`server/src/services/headless-events-schedules-interactions.ts`, and the
headless issue-update route. `issueThreadInteractionService.create` in
`server/src/services/issue-thread-interactions.ts` applies it only to card
markdown (`payload.detailsMarkdown` and `payload.questionSet.description`),
never prompts, option labels, accept/reject labels, titles, or help text.
`autolinkPrRefs` must return the original text if markdown parsing or
rewriting throws; persistence must not fail because of this rewrite.
`isEquivalentCreateRequest` in the same interaction service applies the same
targeted markdown normalization virtually for idempotency comparison, so
cards stored before this rewrite still replay. `sliceUtf16WholeCharacters`
in the autolink module must be used for stored body and description board
event preview truncation so link expansion cannot split a surrogate pair.
The fork diverges because frontbacklabs requires every agent-written PR
mention to be a markdown link at rest for Slack mirroring and linting;
upstream has no frontbacklabs-specific reference rewrite. Taking upstream's
versions of these files would store bare references again, miss the direct
headless write paths, or rewrite raw card fields that must remain verbatim.
Regression coverage: `server/src/__tests__/pr-ref-autolink.test.ts`, the PR
reference rewrite test in
`server/src/__tests__/canonical-issue-structured-parity.test.ts`, the
autolinking tests in
`server/src/__tests__/issue-thread-interactions-service.test.ts`.
This divergence is frontbacklabs-specific and is not a candidate for
upstreaming.

### `provider-quota-backoff`: Provider-quota failures use persisted errorFamily and per-issue exponential backoff.
_Formerly rule 15._
`classifyTerminalFailure` and `parseProviderQuotaResetNotBefore` in
`packages/adapters/hermes/src/gateway/server/terminal-failure.ts` extract the
stated reset time from quota wording (e.g. `resets Dec 12, 4am (UTC)`) into
`retryNotBefore` when the gateway payload omits a retry field.
`readHeartbeatRunErrorFamily`, `computeProviderQuotaBackoffMs`,
`computeProviderQuotaRetryAt`, and `countConsecutiveProviderQuotaRuns` in
`server/src/services/provider-quota-reset.ts`, together with
`countConsecutiveProviderQuotaFailures` in
`server/src/services/provider-quota-backoff.ts`, compute per-issue
exponential backoff (`15m, 30m, 1h, 2h`, capped at `2h`) bounded by
`min(statedReset, now + backoff)` so work never parks past the stated reset
and resets on a successful run or human/agent task change.
Scheduled retries can carry the original user authorization. Check
`scheduledRetryReason` before treating that authorization as new input.
A new task change can still join a retry and reset the delay.
Keep "resets quota backoff when a new comment joins a scheduled retry" and
"counts scheduled retries of the same explicit continuation until the original user wake"
in `server/src/services/provider-quota-reset.test.ts`.
`classifyAdapterFailureForRecovery`, `classifyContinuationFailure`, and
`readProviderQuotaRetryAt` in `server/src/services/recovery/service.ts`,
`scheduleBoundedRetryForRun` and `readTransientRecoveryContractFromRun` in
`server/src/services/heartbeat/retries.ts`,
`continuationCauseIsSystemOwned` / `continuationCauseIsSystemOwnedSql` in
`server/src/services/continuation-cause.ts`,
`continueSweepTaskFromSavedWork` in
`server/src/services/recovery/sweep-saved-work-continuation.ts`, and
`claimContinuation` in `server/src/services/recovery/assigned-work-sweep.ts`
all recognize persisted `resultJson.errorFamily === "provider_quota"`
regardless of `errorCode` (such as `hermes_gateway_run_failed`) and honor
that backoff without changing plain transient 429 retries or
`isProviderQuotaActionRequired`. Taking upstream's versions would ignore
`resultJson.errorFamily` on `hermes_gateway_run_failed`, ignore reset
wording in Hermes error text, and re-queue every issue at ~1 min transient
retries and a flat ~15 min cadence in `continuationAllowance`, saturating
the DB during shared provider quota outages. Regression tests:
"extracts provider_quota and stated reset retryNotBefore from verbatim weekly-limit 429 error without payload retry_not_before"
in `packages/adapters/hermes/src/gateway/server/execute.test.ts`,
"classifies hermes_gateway_run_failed with resultJson.errorFamily provider_quota using min(reset, backoff)"
and "uses stated reset when sooner than backoff and never parks past the stated reset"
in `server/src/services/provider-quota-reset.test.ts`, and
"backs off consecutive hermes_gateway provider_quota retries per issue (15m, 30m, 1h, 2h cap), respects sooner reset, and resets after success"
in `server/src/__tests__/heartbeat-retry-scheduling.test.ts`.
Candidate for upstreaming; if upstream ships equivalent persisted
`errorFamily` quota classification and per-issue exponential backoff, take
upstream's version and drop this rule.

### `remote-mcp-recovery`: Isolate remote MCP call errors and recover known tools inline.
_Formerly rule 20._
A provider can reject one request body with 403 while accepting other
calls. In `server/src/services/tool-gateway.ts`, keep
`executeRemoteHttpTool` and `confirmCallAuthorization` using the live
`toolAccessService.checkHealth` probe after a shared 401/403. A tool
error result must not record a successful health check. Keep
`connectedMcpConnectionFilter` strict for listing and let
`findToolForSession` and `executeTestCall` use `recoverRemoteTool`
on a miss. Probe in `ensureRemoteHealth` after policy and grant checks.
Share `inlineHealthChecks` for 30 seconds and return
`connection_unhealthy` with the connection ID and last error on failure.
Keep `connection_unhealthy` in `MCP_TASK_RETRY_CODES`. In `executeTool`,
preserve the idempotency key when `retryingMcpTaskRecordId` or
`retryingElicitation` identifies a retry of already dispatched work.
Release the key if Stop prevents a protocol-version retry after the
server rejected the first request before running the tool.
Taking upstream would hide all sibling tools behind misleading 404s
until the next scheduled check. Candidate for upstreaming.
Regression coverage in `server/src/__tests__/tool-gateway-remote-errors.test.ts`
"keeps the same and sibling tools usable after HTTP 500 and 403",
"leaves health untouched on a tool error result",
"recovers an errored remote connection before the next call",
"does not probe an errored connection for denied callers",
"keeps known tools unavailable after an insufficient-scope recovery probe",
"recovers an ask-first test call only after approval",
"releases the retry key when a health probe prevents dispatch",
"releases the retry key when Stop interrupts a protocol-version retry",
"shares one failed inline check across MCP and REST test calls",
"rechecks an on-demand target after the 30 second cooldown",
"confirms HTTP %i with a failing connection check".
In `server/src/__tests__/tool-gateway-oauth-and-plugins.test.ts`
"keeps personal OAuth retries independent of organization discovery",
"refreshes customer OAuth after a session 401 without replaying the call, then uses a fresh session on explicit retry".
In `server/src/__tests__/mcp-tasks.test.ts`
"keeps a pending task's key when health blocks collection".
In `server/src/__tests__/mcp-elicitation.test.ts`
"runs a keyed retry again only for the same request".

### `routine-dispatch-connection`: Keep routine dispatch row-lock transactions on one pooled connection.
_Formerly rule 6._
`dispatchRoutineRun` in `server/src/services/routines.ts` must use `withRoutineDispatchLock` from `server/src/services/routine-dispatch-lock.ts`: a dedicated-connection advisory lock serializes a routine's dispatches, the first transaction only validates/opens the dispatch, issue creation and assignment wakeups run after that transaction commits, and a separate short transaction records the run. Silently taking the v2026.1214.0 upstream shape would put `issueService(db).create` and heartbeat wakeups back inside a transaction that holds `routines` and interaction-policy issue row locks while those services use outer pool connections, recreating the client-side self-deadlock/pool wedge. Secret resolution during trigger verification must keep using the transaction executor passed to `resolveTriggerSecret`. The post-wakeup recording transaction must lock the routine before reading or referencing its trigger, matching trigger edit/delete lock order, and must not rewrite a scheduler-claimed `nextRunAt` after the wakeup window because a schedule edit may have committed meanwhile. Regression coverage: `server/src/__tests__/routines-dispatch-pool.test.ts`. Candidate for upstreaming; upstream PR #21208 proposed the same architecture and closed without merging. Keep this rule until a release includes equivalent transaction boundaries.

### `sidebar-recents-limit`: Cap sidebar Recents at 50 and refresh only affected summaries.
_Formerly rule 16._
Unbounded Recents and whole-batch live refetches overloaded the database.
Keep `RECENT_TASKS_DISPLAY_LIMIT` in `ui/src/lib/recent-tasks.ts` and
enforce it in `normalizeRecentTasks` and legacy reads. In
`ui/src/hooks/useRecentTasks.ts`, `useRecentTasks` adds pins outside that limit.
Keep `ui/src/context/LiveUpdatesProvider.tsx` routing live events through
`refreshRecentTaskSummaries` in `ui/src/lib/recent-task-summary-refresh.ts`.
Patch matching rows with `setQueryData`, defer hidden reads and restrict
old-server invalidation to matching batches. Taking upstream would restore
multi-request bursts per visible window. This is a candidate for upstreaming.
Regression coverage:
`ui/src/lib/recent-tasks.test.ts`
"keeps the newest 50 of 500 stored Recents".
`ui/src/hooks/useRecentTasks.test.tsx`
"requests only 50 Recents plus pins from 500 stored tasks",
"refreshes only the affected summaries on one live issue update",
"defers hidden summary updates until visibility returns",
"spaces repeated live reads and combines pending task IDs".
`ui/src/context/LiveUpdatesProvider.fanout.test.ts`
"refreshes ambient lists after one normal batch when the company is quiet".

### `skill-cache-convergence`: Concurrent runtime skill preparation must converge after cold fills.
_Formerly rule 19._
Keep the shared-reader waiter regression and the fork fixes for upstream #25298.
In `skill-version-cache.ts`, `publishSkillDirectoryAtomically` must repair ENOTDIR collisions or a file or symlink can block every later read.
In `company-skills.ts`, `createVersion` must recheck execution snapshots under the skill row lock to avoid duplicate revisions.
In the same service, `materializeRuntimeSkillFiles` must publish complete fallback directories so a reader cannot snapshot an empty file.
In `skill-package-cache.ts`, `trimSkillPackageCache` must handle a burst within its time budget because other readers can skip eviction.
Candidates for upstreaming. Drop each override when upstream provides equivalent coverage and behavior.

### `slack-person-mentions`: Paperclip person links reach Slack as real mentions.
Before `projectSafeChatPublication` drops non-HTTPS links, every Slack writer of
agent- or person-authored text calls `resolveSlackMentions` in
`server/src/services/chat-channels/slack/outgoing-mentions.ts`. It turns
`[@Name](user://<id>)` into `<@SLACK_ID>` only through one confirmed identity
link in the same company and Slack workspace. Unlinked people, agents and card
titles get the plain name. `PaperclipSlackFormatConverter` in
`server/src/services/chat-channels/slack/format-converter.ts` keeps any other `@word` as written.
Taking upstream sends the literal `<@Ryan>`, which notifies nobody. Regression
tests in `server/src/services/chat-channels/slack/outgoing-mentions.test.ts`:
"sends a %s in posts and edits",
"uses only one confirmed link from the same company and workspace",
"stores a real mention when an agent replies on a Slack task".
Candidate for upstreaming.

### `stale-run-cancel`: RunId-less preservation evidence cannot crash the stale-queued-run cancel.
_Formerly rule 3._
`deferUnstartedUserComment` in `server/src/modules/run-dispatch/adapters/postgres.ts` resolves the run-scoped `heartbeatRuns` arm from `issueRecoveryActions.evidence` through `readNonEmptyString(evidence.runId) ?? readNonEmptyString(evidence.sourceRunId)` and passes `undefined` to `and()` when neither key holds a non-empty string, so the arm is skipped instead of interpolating `id::text = ` with an empty parameter (a `= )` syntax error that aborted the whole cancel transaction). With the arm skipped the candidate scan can match several stopped native runs, so it orders by `finished_at desc nulls last` and takes the most recently finished one — the active hold tracks the latest interruption and its stop boundary is the strictest. `evidence` is free-form JSONB defaulting to `{}`, so a preservation action can legitimately carry no run id. The v2026.1214.0 tag still interpolates `evidence.runId` unguarded. Candidate for upstreaming; if upstream ships an equivalent guard, take upstream's version and drop this rule.
Regression coverage in `server/src/modules/run-dispatch/adapters/postgres.test.ts`:
"defers a queued user comment when the blocking preservation action's
evidence has no runId", "defers a queued user comment against the stopped
run named only by sourceRunId", and "bounds a queued user comment by the
most recently finished matching run when evidence has no runId".

### `terminal-sweep-backoff`: Bound Git work for terminal workspace sweeps.
In `server/src/services/execution-workspaces.ts`, keep `assessDelivery` HEAD
reads scoped to a company, folder and sweep page. In `sweepTerminalWorkspaces`,
keep bounded local holds and schedule their growing deadlines. Issue and workspace
hints and lifecycle changes invalidate them. Read fresh status and HEAD before
archive and retain `assertTerminalCleanupGitStateUnchanged`. Upstream spawns Git
per row and cycles through a 256-entry retry cache, stalling the server on large
shared folders. Candidate for upstreaming.
Regression tests in `server/src/__tests__/execution-workspaces-service.test.ts`:
"reads HEAD once per shared folder on a sweep page",
"backs off 300 shared rows and wakes only changed or hinted rows",
"rechecks shared local data with a one-day maximum delay",
"keeps a shared folder when %s changes during delivery verification".

### `ui-polling-throttle`: Pause background board polling and back off slow reads.
_Formerly rule 21._
Under `ui/src/lib`, keep `page-visibility.ts` focus and visibility checks,
`foreground-polling.ts` (`bindBoardPolling`, `nextPollDelay`) and the
`AppQueryClient` hooks in `query-client.ts`. Route disconnected board
reads through `setBoardFallback` in `ui/src/context/LiveUpdatesProvider.tsx`.
In `ui/src/components`, keep `readLogPage` and `RunLogPoll` from
`transcript/run-log-poll.ts` in `transcript/useLiveRunTranscripts.ts`,
`run-log/LogViewer.tsx` and `useSummaryDraftStream.ts`.
Upstream visibility alone lets idle windows overload the server with
attention, issue and log reads. Preserve one resume per key, exponential
delays after slow or failed reads, live refreshes, and the three-read
log limit. Poll only live logs. Candidate for upstreaming.
Keep "refreshes a paused badge once across tab restore and socket reopen"
and "reconciles final cost totals when the last subtask finishes before focus"
in `ui/src/context/LiveUpdatesProvider.recovery.test.tsx`.
Regression tests in `ui/src/lib/foreground-polling.test.tsx` include
"pauses visible blurred decisions reads and resumes once per key",
"doubles timeout abort and server error delays to sixty seconds" and
"limits ten simultaneous transcript reads to three".

### `verified-person-wakes`: Resolved no-replay recovery holds do not fence verified person wakes.
_Formerly rule 2._
Verified input only bypasses resolved recovery holds. Keep the company status gate ahead of admission in `server/src/services/heartbeat/queue.ts` so a person comment cannot launch work during Emergency STOP.
`executionBlockerPredicate({ includeResolvedReplayHolds, excludeOperatorStops })` in `server/src/services/execution-blocker.ts` composes `effectiveReconciliationHoldPredicate({ includeResolvedReplayHolds })` from `server/src/services/pre-dispatch-execution-evidence.ts` so resolved `replay:"blocked"` evidence remains authoritative for automatic continuation, while `getExecutionBlocker`'s `userInitiated` option drops the resolved-residue arm for verified human input. `enqueueWakeup` in `server/src/services/heartbeat/queue.ts` validates a task-Retry receipt before recording its `taskRetryRequestId`; the wake-admission `readBlocker` in `server/src/modules/wake-queue/adapters/postgres.ts` treats only an authored user wake comment (`authorUserId` match, `authorType:"user"`, not deleted, not run-authored), one of those validated Retry receipts, or an exact queued-message Interrupt receipt as user-initiated. `verifiedPersonWake` in `server/src/modules/run-dispatch/adapters/postgres.ts` re-verifies the run's own wake receipt at dispatch, including the coalesced `task_retry` receipt recorded as `contextSnapshot.taskRetryRequestId`, so admission's relaxed read cannot produce runs dispatch cancels with `execution_reconciliation_required`. A board operator's exact queued-message Interrupt receipt is verified person authority at admission and dispatch even when the saved comments have another author; dropping that second lookup re-cancels resumed Retries or interrupts behind a resolved hold.
A recovery action whose source run carries durable `resultJson.cancellation` evidence for a user/operator Stop or queued-message interrupt likewise must not fence verified person input: `executionBlockerPredicate`'s `excludeOperatorStops` arm, the user-initiated blocker read and operator-stop continuation path in `server/src/services/explicit-native-continuation.ts`, and the `readCommentCandidates` adoption read in `server/src/modules/wake-queue/adapters/postgres.ts` form one contract. The exemption is only recovery bookkeeping: physical stop-proof gates (`remote_cleanup`, `local_cleanup`, process identity/running checks, retained native-session cleanup, and `cleanup_pending`) still apply, and workspace repair evidence keeps the hold. The stop itself is never replayed, while crash/process-loss recovery for non-operator failures still uses the active hold and cleanup gates.
On this deploy line those operator-stop rows still feed explicit admission's physical stop-proof source checks: an exact queued-message Interrupt for the run it just stopped may continue only after the source satisfies the gates, and for a legacy `hermes_gateway` run that means terminal gateway proof in `resultJson.status`.
Older resolved `preserve_without_replay_v1` rows whose `automaticRecovery.replay` is `blocked` are different: when the wake queue's `userInitiated` blocker read is null, `admitExplicitNativeContinuation` verifies their terminal legacy source rows and omits them from source checks for a verified person comment, board Retry, or targetless queued Interrupt; if no other row remains it admits without `onBlocked`. The row's resolved `outcome` is irrelevant because the blocker keys on `automaticRecovery.replay`, not outcome. Active/escalated holds, automatic/system wakes, native runs, and the exact current Interrupt target keep the physical gates.
A later success also ends such a hold for automatic wakes: `supersededReplayHoldPredicate` in `server/src/services/pre-dispatch-execution-evidence.ts` drops a resolved `replay:"blocked"` row once a run created after `resolvedAt`, by the same agent on the same task, has `succeeded`. Without it a card answer or monitor stays deferred forever after a successful Retry. Active or escalated rows, later failures or cancellations, workspace repair evidence and system recovery keep the hold, and the retry-chain proof still reads superseded rows as history. `issue-monitor-deferral.ts` applies the same predicate to its parked row. A busy Hermes host closes runs slowly, so a Stop whose caller sets `waitForSlowStop` in `CancelRunOptions` waits `OPERATOR_STOP_GRACE_MS` for terminal proof, counted from the Stop even while the run is still being created, and never less than `STOP_GRACE_MS` once the stop request can go out. It must stay below the 60-second Stop response wait and below `LEGACY_CONTROLLER_LEASE_MS` minus `LEGACY_CONTROLLER_RENEW_MS`, because the lease is not renewed after a Stop. Only the comment and queued-message Interrupt (`operatorInterruptCancelOptions` in `routes/issues.ts`) and the run Stop route (`POST /heartbeat-runs/:runId/cancel`) set it. Never derive it from `cancelledByActorType`: subtree holds and Slack session stops record a person too, and a caller that stops several runs in turn would wait on each one. Every other Stop, server shutdown and a lost controller lease keep the short `STOP_GRACE_MS`, and a shutdown or any such Stop during a pending longer wait shortens it through `settleSoonSignal`, so the adapter settles inside the shutdown deadline and an emergency STOP is not held up by a person's earlier Stop. `closeRunAdmissionForShutdown` must run before the shutdown drains HTTP requests, because a person's Stop request stays open while its adapter waits. Regression coverage: "a resolved no-replay hold with $kind holds automatic wakes: $holds", "a card accepted $accepted a $retry Retry behind a resolved Hermes no-replay hold is delivered: $delivered", and "waits for a stopped run that completes after %s ms: proof %s (%s)".
Native repair receipts can contain a `workspaceRestoreFailure` or
`workspaceRestoreRecovery` lease IDs without a legacy schema. Keep
`hasRestoreEvidence` in the candidate query so a verified comment cannot
start work before repair. Keep the dispatch regression
"checks native restore evidence without a legacy schema for a verified person message (%s)".
These tests cover "admits a verified person comment behind a resolved
no-replay hold and claims it at dispatch", "verifies a resumed person Retry
through its receipt wake behind a resolved no-replay hold", "a recorded
operator stop remains an automatic hold but not a fence for new human
input", and "admits a verified person comment behind a resolved Hermes
no-replay hold with outcome %s".
The v2026.1214.0 tag matches resolved `replay:"blocked"` rows regardless of status in `effectiveReconciliationHoldPredicate()` and has no `userInitiated` or `excludeOperatorStops` blocker read. Taking that shape fences every wake permanently; a predicate-only port without dispatch-gate verification reintroduces admit-then-cancel. Regression coverage: `server/src/services/execution-blocker-read.test.ts`, `server/src/modules/run-dispatch/adapters/postgres.test.ts`, `server/src/modules/wake-queue/adapters/postgres.test.ts`, `server/src/services/heartbeat/queue.test.ts`, and `server/src/services/explicit-native-continuation.test.ts`. Candidate for upstreaming (upstream PR #22344); until upstream lands an equivalent covering both gates, keep all pieces through merges.
