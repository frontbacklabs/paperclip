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

This repo is the `frontbacklabs/paperclip` fork of `paperclipai/paperclip`. The rules below record deliberate fork divergences. On every upstream merge and every review or edit touching these areas, preserve them — do not silently adopt upstream's version. Treat these entries as interim overrides: when upstream ships an equivalent implementation, take upstream's version and delete the rule.

1. **Keep routine dispatch row-lock transactions on one pooled connection.**
   `dispatchRoutineRun` in `server/src/services/routines.ts` must use `withRoutineDispatchLock` from `server/src/services/routine-dispatch-lock.ts`: a dedicated-connection advisory lock serializes a routine's dispatches, the first transaction only validates/opens the dispatch, issue creation and assignment wakeups run after that transaction commits, and a separate short transaction records the run. Silently taking the v2026.1202.0 upstream shape would put `issueService(db).create` and heartbeat wakeups back inside a transaction that holds `routines` and interaction-policy issue row locks while those services use outer pool connections, recreating the client-side self-deadlock/pool wedge. Secret resolution during trigger verification must keep using the transaction executor passed to `resolveTriggerSecret`. The post-wakeup recording transaction must lock the routine before reading or referencing its trigger, matching trigger edit/delete lock order, and must not rewrite a scheduler-claimed `nextRunAt` after the wakeup window because a schedule edit may have committed meanwhile. Regression coverage: `server/src/__tests__/routines-dispatch-pool.test.ts`. Candidate for upstreaming; upstream PR #21208 is the same architecture and should replace this fork rule once merged and released.

2. **Execute decision-created issues on the decision transaction.**
   In `server/src/services/decisions.ts`, the `create_issue` decision effect must pass the active transaction as the third argument to `svc.create`, use a transaction-scoped authorization service inside the effect transaction, and keep issue-create validation, workspace-resolution settings, and assignability reads on that executor. Silently taking upstream's current shape would construct or validate the child issue through the outer pool while the decision transaction holds interaction-policy row locks on its parent, recreating the same client-side self-deadlock class as routine dispatch. Regression coverage: `server/src/__tests__/decisions-service.test.ts` — "executes a create_issue effect without re-entering the connection pool" with a one-connection pool. Candidate for upstreaming; upstream master still has the outer-pool call.

3. **Hermes gateway terminal and session usage preserve billing and cache-token accounting.**
   `parseUsage`, `resolveRuntimeBilling`, and `extractModel` in `packages/adapters/hermes/src/gateway/server/execute.ts` must read Hermes terminal `usage.cache_read_tokens` / `usage.cache_write_tokens` and `runtime.provider` / `runtime.model`: subtract cache reads from Hermes' total prompt-token count, keep cache writes inside `inputTokens`, populate `cachedInputTokens` and `cacheWriteTokens`, prefer the runtime model over the `hermes-agent` placeholder, strip only a trailing context-window suffix for pricing while retaining `resultJson.model_raw`, classify explicit Claude subscription routes as Anthropic `subscription_included` and direct `anthropic` / `openai` routes as `api`, and emit terminal usage with `usageBasis: "per_run"`. Unrecognized routes must keep provider `hermes_gateway` and unknown billing. When terminal runtime identity or cache tokens are incomplete, the adapter must best-effort read `GET /api/sessions/{session_id}`; `packages/adapters/hermes/src/gateway/server/session-usage.ts` treats Hermes session input/output/cache/reasoning counters as cumulative, and only a nonnegative same-session delta whose reconstructed prompt tokens (input+cache-read+cache-write) and output tokens exactly match the terminal run's per-run totals may populate per-run `cachedInputTokens` and `cacheWriteTokens`. First snapshots, rotated session ids, negative deltas, intervening shared-session work, stale counters, malformed responses, and fetch failures leave the split unknown while preserving successful run results. When the terminal payload lacks `session_id` but still needs this fallback, `execute.ts` must make one bounded `GET /v1/runs/{run_id}` with an abort timeout and use only the returned run-status record's `session_id` for the session-stats fetch. Hermes builds SSE `run.completed` from terminal output/usage/runtime fields only, while the pollable run-status record receives `session_id` at queue time, so SSE-ended runs otherwise skip the fallback silently. Resolution failure must preserve the terminal result and emit exactly one redacted stderr line. The adapter `sessionCodec` in `packages/adapters/hermes/src/gateway/server/index.ts` must persist the normalized `sessionUsageSnapshot`. `runtimeProvider` is a fork-only optional config field whose value feeds `resolveRuntimeBilling` only as fallback, while terminal `runtime.provider` and `runtime.model` win when present. Silently taking the upstream v2026.1202.0 adapter drops the Hermes runtime model and cache-token split, leaves usage on the transport provider with unknown billing, makes server cost accounting unknown/unpriced or charge cache reads as full-price input, and leaves SSE-ended runs unknown when their terminal event omits `session_id`; copying cumulative counters directly would multiply cost across every run in an issue-scoped Hermes session. Regression coverage: `packages/adapters/hermes/src/gateway/server/execute.test.ts` — "maps Hermes subscription runtime usage into Paperclip cache and billing fields", the session usage fallback tests, and "resolves the session id from run status when the SSE terminal omits it". Candidate for upstreaming.

4. **Hermes run replies keep up to 20,000 characters.**
   `HERMES_RUN_SUMMARY_MAX_CHARS` and `sliceHermesRunSummary` in `packages/adapters/hermes/src/shared/run-summary.ts` are shared by `packages/adapters/hermes/src/gateway/server/execute.ts` and `packages/adapters/hermes/src/server/execute.ts`; both adapters must use the helper for final Hermes output/response summaries rather than upstream's 2,000 character literal. Upstream slices run summaries to 2,000 characters, which cuts agent replies mid-sentence in the issue thread because the summary becomes the reply comment. Taking upstream's version restores those truncated replies. Regression coverage: the summary-length tests in `packages/adapters/hermes/src/gateway/server/execute.test.ts` and `packages/adapters/hermes/src/server/execute.onspawn.test.ts`, covering a 5,000-character reply preserved at 5,000 characters, a 25,000-character reply capped at exactly 20,000 characters, and an emoji kept whole at the cutoff. Candidate for upstreaming; if upstream ships an equivalent shared cap, take upstream's version and drop this rule.

5. **Chat publication commits lock endpoint before conversation and retry transient post-send conflicts.**
   The post-send commit in `server/src/services/chat-channels/publications/worker.ts` must update `chat_endpoints` before inserting the outbound `chat_message_links` row, and `stageSlackFilePublicationSuccess` in `server/src/services/chat-channels/slack/file-receipts.ts` must use the same endpoint-before-link order. `isTransientCommitConflict` and `retryTransientCommitConflict` in `server/src/services/chat-channels/publications/worker.ts` must retry only PostgreSQL `40P01` deadlocks and `40001` serialization failures of that post-provider-acceptance commit, up to four total attempts, before the publication can become `delivery_unknown`. The fork carries upstream PRs #17714 and #20249 because they are open and unmerged upstream, while the production deployment hit the Slack thread stall repeatedly. Taking upstream's pre-fix version would reverse the lock order and drop the retry: after Slack accepts a message, an aborted receipt commit leaves the publication `delivery_unknown`, which blocks every later reply in that Slack thread. Regression coverage: `server/src/__tests__/chat-channels.integration.test.ts` — "commits a run progress message while inbound wakeup authorization holds the endpoint", "commits a Slack file while inbound wakeup authorization holds the endpoint", and the "retries the post-send commit of a provider-accepted publication" cases ("publishes after one deadlock", "falls back to delivery_unknown while a serialization failure persists", and "does not retry another database error"). Drop this rule once upstream merges and releases both PRs #17714 and #20249.
