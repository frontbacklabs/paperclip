# RCA: 2026.1202 database lock / pool wedge

## Executive summary

The production wedge was caused by upstream commit `5bad074baa814b2db817147345d9012e1e80a8dd`, PR [paperclipai/paperclip#20411](https://github.com/paperclipai/paperclip/pull/20411), interacting with an older routine-dispatch structure that already performed service work through the outer connection pool inside a transaction.

PR #20411 added `assertAgentInteraction(..., lock: true)`. With locking enabled, `server/src/services/agent-interaction-policy.ts:47-63` reads issue and parent rows with `FOR UPDATE` and agent rows with `FOR SHARE` or `FOR NO KEY UPDATE`. In `dispatchRoutineRun` on the 2026.1202 line, that lock is taken inside the dispatch transaction. The same transaction then calls `issueService(db).create(...)` and the heartbeat wakeup service. Both services close over the outer pool, not the active transaction. The child-issue insert and nested permission checks need the parent issue row already locked by the outer transaction. The outer transaction waits for the nested pooled work; the nested pooled work waits for the outer transaction's row lock. PostgreSQL cannot detect this as a server-side deadlock because the lock holder is idle in transaction, waiting in application code.

The same class exists in decision execution: a `create_issue` effect locks its parent through `assertAgentInteraction(..., lock: true)` and then called `issueService(db).create(...)` without passing the active transaction. This was still present on upstream master when checked.

The root fix is in PR [frontbacklabs/paperclip#16](https://github.com/frontbacklabs/paperclip/pull/16), head `2e57df9c899517b4833b4a682d74ad2f7e1b581c`, base `deploy/2026.1202.0-fork.3` (`ad51e852150c38c1eaa12d2140721a05e116bf19`). It backports and adapts upstream PR [paperclipai/paperclip#21208](https://github.com/paperclipai/paperclip/pull/21208), and separately keeps decision effect execution and issue-create validation on the deciding transaction.

## Mechanism

### 2026.1202 routine path

On `ad51e85` / `acc95b0`:

- `server/src/services/routines.ts:699` constructs `issueSvc = issueService(db)`.
- `server/src/services/routines.ts:703-705` constructs `heartbeat = heartbeatService(db, ...)`.
- `server/src/services/routines.ts:1869` opens the dispatch transaction.
- `server/src/services/routines.ts:1871-1873` takes the routine row `FOR UPDATE`.
- `server/src/services/routines.ts:1887-1890` calls `assertAgentInteraction(tx, ..., parentIssueId, lock: true)`. Through `agent-interaction-policy.ts:47-63`, this takes the parent issue row `FOR UPDATE` and relevant agents `FOR SHARE`.
- `server/src/services/routines.ts:2014-2039` calls `issueSvc.create(...)` without passing `tx`. Because `issueSvc` was constructed with outer `db`, issue creation opens separate pooled transaction(s).
- `server/src/services/routines.ts:2077-2088` calls `queueIssueAssignmentWakeup` with the outer heartbeat service while the dispatch transaction is still open.

Instrumentation of the no-lock control run showed the exact pooled transaction nesting for every dispatch:

1. `dispatchRoutineRun` at `server/src/services/routines.ts:1869`.
2. `issueService.create` at `server/src/services/issues.ts:11298`.
3. `withAccountingReadSnapshot` at `server/src/services/accounting-transaction.ts:112`.
4. `withIssueAdmission` at `server/src/modules/wake-queue/adapters/postgres.ts:1346`.

In the wedged runs, `pg_stat_activity` showed multiple sessions idle in transaction. The transaction opener instrumentation named `dispatchRoutineRun` at `routines.ts:1869`, entered through `routes/routines.ts:729`. In the first manual proof, the idle backend's last query was the interaction-policy issue read, while another backend was active in `Lock` waiting for the same transactionid.

### 2026.1117 equivalent

`f69018f776a0aefa7934d6f6e056870d6fff35f3` already had the older pooled-work shape:

- routine transaction at `server/src/services/routines.ts:1790`,
- routine row lock at `1792-1794`,
- `issueSvc.create` inside that transaction at `1909-1934`.

It did **not** have `assertAgentInteraction` in `routines.ts`. Therefore it had a latent pool-pinning risk under artificial concurrent dispatch, but it did not have the deterministic parent-row self-deadlock. This explains why the stable line could run cleanly in production while the 1202 line wedged under routine shapes that production already had.

### Decision path

On the 1202 line:

- `server/src/services/decisions.ts:480-487` takes interaction-policy locks. For `create_issue`, `parentIssueId` is `effect.draft.parentId ?? target.id`.
- `server/src/services/decisions.ts:507` constructs `issueService(db)`.
- `server/src/services/decisions.ts:552-555` called `svc.create(...)` without the third `tx` argument.

A `create_issue` effect therefore reproduced the same client-side self-deadlock. A focused bounded-pool regression test failed before the fix because execution did not settle. Passing `tx` as the third argument fixed it.

## Introducing commit

`git log -S` and diff inspection identify:

- `5bad074baa814b2db817147345d9012e1e80a8dd` — `feat: add individual agent interaction permissions (#20411)`.

The commit is in `v2026.1202.0` and not in `v2026.1117.0`. It added about 60 `lock: true` occurrences in `server/src` and introduced the interaction-policy row-lock primitive.

Control proof: on BAD2, changing only the four `routines.ts` `lock: true` call sites to `lock: false` (keeping the permission checks) changed the same reproduction from fail to pass.

## Reproduction design

The harness is in `/home/ubuntu/repos/pc-rca-artifacts/harness/` on the investigation VM. It uses:

- PostgreSQL 17.12 in Docker (`pc-rca-pg17`),
- the real server from each worktree, black-box over HTTP,
- `DATABASE_POOL_MAX=10`,
- `idle_in_transaction_session_timeout` off,
- 20 HTTP-adapter agents,
- 200 seeded issues, with only 20 initially assigned,
- 21 routines, of which 6 are agent-authored parented routines,
- sequential manual fires of the parented routines,
- one-second samples of `pg_stat_activity` / lock state,
- test-only transaction instrumentation that logs opener stack, backend pid, commit, and rollback.

The final discriminating shape is intentionally sequential. Concurrent parented manual fires wedge even the 1117 line because the older pooled-work structure can pin the pool under artificial simultaneous dispatch. That concurrent behavior is a real latent contributor, but it is not the regression discriminator. One parented agent-authored fire is enough to self-block the 1202 line.

Callback harness: the stub now replays authenticated live-agent callbacks. Because the generic HTTP adapter does not itself receive a minted token, the harness mints the same per-company run-bound local agent JWT shape the server issues to JWT-capable adapters and sends `X-Paperclip-Run-Id`. The server validates that JWT against the real running `heartbeat_runs` row. Concurrent with a non-parented routine burst on pool size 10, every real invocation attempted: a comment on its own issue, a cross-issue comment on an issue owned by another agent, a status PATCH, and a child issue under another agent's issue. One invocation replayed the production wedge-2 sequence: create child B, manually fire an agent-authored parented routine, then cross-comment on B. On the fix head this produced 34 successful repetitions of each routine callback operation plus the full wedge-2 sequence, with zero callback errors.

## Measured results

| Line | Result | first idle-in-tx >10s | first idle-in-tx >30s | max idle-in-tx | max health latency |
| --- | --- | ---: | ---: | ---: | ---: |
| GOOD `f69018f776a0aefa7934d6f6e056870d6fff35f3` | pass | none | none | 0.072s | 0.204s |
| BAD1 `acc95b007e5ebf1f54aa199b23a48e928ed1540c` | fail | 18.389s | 38.805s | 116.531s | 3.003s timeout |
| BAD2/base `ad51e852150c38c1eaa12d2140721a05e116bf19` | fail | 18.382s | 38.823s | 112.641s | 3.010s timeout |
| BAD2 with only routine interaction locks disabled | pass | none | none | 0.060s | 0.144s |
| fix head `2e57df9c899517b4833b4a682d74ad2f7e1b581c` | pass | none | none | 0.047s | 0.118s |

Pass criteria were no session idle in transaction over 30s and health latency under 2s.

### Authenticated live-agent callback harness

| Line | Result | first idle-in-tx >10s | max idle-in-tx | max health latency |
| --- | --- | ---: | ---: | ---: |
| GOOD `f69018f776a0aefa7934d6f6e056870d6fff35f3` | pass | none | 0.580s | 0.163s |
| BAD2/base `ad51e852150c38c1eaa12d2140721a05e116bf19` | fail | 46.092s | 96.674s | 3.003s timeout |
| fix head `2e57df9c899517b4833b4a682d74ad2f7e1b581c` | pass | none | 0.402s | 0.580s |

Coverage passed on GOOD and the fix head: 54 real adapter invocations, 52 successful repetitions each of own-issue comment, cross-issue comment, status PATCH, and child-create, plus the complete wedge-2 child/manual-fire/cross-comment sequence. On BAD2 the ordinary callback operations also succeeded, but the wedge-2 manual fire did not complete: it opened the self-blocking dispatch and the following cross-comment could not complete. That is the measured failure, not harness missing coverage.

## Focused regression proof

- `server/src/__tests__/routines-dispatch-pool.test.ts` copied onto unmodified BAD2: 12/12 tests failed in 186.79s. The principal failures were 15s dispatch-settle timeouts.
- Same test on the fix, plus two race regressions added during review: 14/14 passed in 26.88s.
- New decision test before the `decisions.ts` fix: failed because `create_issue` decision execution did not settle.
- New decision test after the fix: passed.
- Full `decisions-service.test.ts`: 57/57 passed in 22.35s.
- `routines-e2e.test.ts`: 21/21 passed in 36.52s.
- Server typecheck passed. Layer file counts: 1281 below, 772 cycle, 307 above, 909 tests, 509/510/498 test trees.

## What fork PR #13 did

PR #13 (`31cf4c6c18`) moved wake-admission reads into the admission transaction by threading `tx` through heartbeat/queue/run-preparation code. It is not the root cause:

- BAD1 (`acc95b0`, without PR #13) wedges with nearly identical timing and maxima to BAD2 (`ad51e85`, with PR #13).
- The deterministic self-deadlock exists before wake admission completes; the parent row is locked before `issueSvc.create` is called.
- Moving reads onto `tx` is directionally correct for the outer-pool class, although it can lengthen admission transactions.

I did not revert PR #13 because the evidence does not show that it introduces or is necessary for the wedge.

## What fork PR #15 did

PR #15 was a useful lead but not the root fix:

- `af92d392c9` made parts of `issueSvc.create` use the caller transaction and moved routine wakeups after commit.
- `a494996ecb` moved gate facts onto a transaction.
- `27552950` adjusted schedule-edit compensation.

It did not move issue creation outside the routine row-lock transaction or otherwise implement the upstream #21208 serialization/split. Its repro also wedged fork.1 and fork.2 the same way, so it did not discriminate GOOD from BAD. The final branch does not cherry-pick PR #15. One PR #15 lead was nevertheless confirmed in focused form: issue-create validation had to use the caller executor for the decision path. The final implementation performs that propagation directly and uses the upstream #21208 split instead of PR #15's routine structure.

## Fix design

The fix branch is `fix/1202-tx-lock-root-cause`, head `2e57df9c899517b4833b4a682d74ad2f7e1b581c`, base `deploy/2026.1202.0-fork.3`.

Routine dispatch now:

1. Uses `withRoutineDispatchLock` (`server/src/services/routine-dispatch-lock.ts`) to serialize dispatches for one routine with `pg_advisory_xact_lock` on a dedicated connection.
2. Uses a short `openDispatch` transaction for validation, idempotency, interaction-policy locks, and live-issue checks.
3. Commits that transaction before issue creation and assignment wakeup.
4. Runs issue creation and wake admission outside the row-lock transaction.
5. Records the routine run in a separate short transaction.
6. Resolves trigger secrets through the transaction executor.

Decision execution now uses a transaction-scoped authorization service, passes `tx` into `svc.create` for `create_issue` effects, and keeps issue-create settings and assignability validation on that same executor. A one-connection regression test timed out before this propagation and passes after it.

Review hardening added three concurrency invariants: post-wakeup run recording locks the routine before reading or referencing a trigger, it does not rewrite a scheduler-claimed `nextRunAt` after a concurrent schedule edit, and company deletion locks routine rows before deleting their triggers.

No pool-size or timeout setting was changed. No migration was added.

Commits after the first fix head `69a2f4a0a1c2d0503118a8b70e40bb5037dac7df`:

- `a50e795d05` — preserves concurrent schedule edits by not rewriting a scheduler-claimed `nextRunAt` in post-wakeup recording.
- `d2338a779b` — makes post-wakeup recording lock the routine before reading or referencing its trigger, matching trigger edit/delete order.
- `f73d693dde` — documents the routine-dispatch fork invariant in `AGENTS.md`.
- `0e473161fd` — keeps decision-effect authorization, issue-create validation, settings, assignability, and child creation on the deciding transaction.
- `3befb2c688` — makes company deletion lock routine rows before deleting their triggers.
- `2e57df9c89` — makes workspace-source resolution read instance settings through the caller's transaction reader.

## Whole-class audit

I audited the `lock: true` sites introduced or exposed by #20411, with emphasis on issue creation/comments, routines, decisions, document/work-product writes, issue-thread interactions, wake admission, and native runtime tool paths.

Confirmed outer-pool-in-transaction sites:

1. `server/src/services/routines.ts` — fixed by the upstream #21208 backport.
2. `server/src/services/decisions.ts:552-555` — fixed by passing `tx` to `svc.create` and by keeping authorization/settings/assignability reads on the transaction executor.

Cleared or lower-risk patterns:

- `server/src/services/work-products.ts`: assertions and subsequent inserts/updates use the same transaction executor.
- `server/src/services/documents.ts` and `document-annotations.ts`: assertions and subsequent writes use `tx`.
- `server/src/services/issues.ts` comment/update paths generally accept `dbOrTx`; route and service callers pass `tx` where an outer transaction exists.
- `server/src/modules/wake-queue/adapters/postgres.ts` uses the admission transaction for blocker/recovery reads after PR #13.
- `server/src/services/issue-thread-interactions.ts` passes `tx` into `issueService(db).update` in the inspected interaction paths.
- `server/src/services/case-handoffs.ts` and native-runtime creation paths construct `issueService(tx)` or pass `tx`.
- Email/chat channel creation paths pass `tx` into issue creation.
- Voice creation paths pass `tx` into issue creation.
- Responsibility delegation passes `tx` into issue creation.

Remaining unverified or not fully exercised:

- The recovery service contains many top-level `issueService(db).update` calls. They are safe when not nested in a caller transaction, but the entire dynamic recovery matrix was not exhaustively exercised.
- Company portability/import paths are transaction-heavy but were not part of the production-shaped wedge reproduction.
- The latent concurrent-dispatch pool-pinning class exists on both lines. The fix reduces it for routines by splitting dispatch work, but this RCA does not prove every possible concurrent background-loop combination is impossible.

## Commit-by-commit audit

Method: the range `v2026.1117.0..v2026.1202.0` was filtered to 207 commits touching DB-access code in routines, issues/comments, wake/admission, heartbeat/recovery, interactions/cards, documents/work-products, or DB client/pool infrastructure. The high-risk rows were manually inspected for row locks and outer-pool use. `cause` means proven necessary by the reproduction/control. `contributor` means plausibly increases lock pressure or expands the locked surface but is not sufficient/proven as the trigger. `cleared` means no evidence tying it to the client-side self-deadlock after inspection.

| sha | title | mechanism class | verdict | evidence |
| --- | --- | --- | --- | --- |
| `98e0f1fc0d97` | fix(native-runtime): a stopped run cannot close a task another run continues; deliver a pre-restart comment at once (#20216) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `267f54ef7264` | fix(chat): make task-not-found, unreachable-MCP and board denials final for agents (#20208) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `780f378f6049` | fix(recovery): settle a local workspace command whose server process died mid-command (#20233) | row-lock, outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `ba75b44c3ca8` | fix(chat): name the addressee on human-only card denials and list team requirements (#20245) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `1b09920a64ab` | fix(issues): refuse agent status changes that detach another run's live execution (#20271) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `1004e5518095` | fix(recovery): stop stall wakes from failing setup on a held workspace (#20273) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `3ef45fdd9272` | fix(recovery): let a new task wait for its manually paused assignee (#20281) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `d10c6e0e8b30` | fix(chat): hold a chat message at the agent's daily limit instead of dropping it (#20292) | row-lock, outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `ef2b8d53244b` | fix(issues): make every Retry start work or say why (#20283) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `099adb272896` | fix(recovery): settle a remote workspace save that stopped without finishing (#20291) | row-lock, outer-db, heartbeat-runs | cleared | Heartbeat-run locking/recovery change; the same 40001 class appears on GOOD and no leaked opener stack points here. |
| `8fe524f796eb` | fix(issues): let the board confirm an unidentified run stopped instead of an endless Retry wait (#20310) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `a3e7e6333006` | Guard Native recovery with process-space proof and explicit containment (#19813) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `f56b097fbd25` | fix(recovery): move stranded legacy subtasks off a parent's held workspace (#20314) | row-lock, outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `251c6d5c6961` | fix(recovery): settle a remote workspace save whose process died mid-save (#20326) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `0f71ab796ef2` | fix(issues): name the existing order in dependency-cycle denials (#20342) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `93f7c3b5d34a` | fix(tasks): keep a budget-held Retry's failure visible and refresh the open task (#20338) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `7f55323abbe4` | fix(recovery): end a remote workspace epoch whose writer died during preparation (#20346) | row-lock, outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `1baac2788831` | feat(server): chat bootstrap reads for instant task opens (#20355) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `facd409073c3` | perf(workspaces): index legacy workspace companion lookups (#20372) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `3cc1032f6a97` | fix: deliver saved answers to dependency-blocked tasks (#20363) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `09241442ea1d` | fix(server): let a native reviewer approve its review stage (#20373) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `c985541a57be` | perf(db): index retry-exhaustion receipts for the attention scan (#20386) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `7e93ccb4b331` | perf: fetch recent task summaries in one request (#20389) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `b09f17fbfdf4` | fix(agents): repair queued setup through task connection cards (#20361) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `e1010e767884` | perf(api): per-phase Server-Timing for the Mine inbox snapshot (#20408) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `ab80fea62f74` | perf(recovery): probe run bindings per comment in the lost-wake check (#20412) | heartbeat-runs | cleared | Heartbeat-run locking/recovery change; the same 40001 class appears on GOOD and no leaked opener stack points here. |
| `0116e4595832` | perf(db): index pending budget Stops instead of scanning all run results (#20391) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `326df52673b4` | perf(api): rank Mine inbox candidates from the participation set (#20413) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `347d85fef3e5` | perf(chat): index GitHub review lookups and share review-wait reads (#20400) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `5bad074baa81` | feat: add individual agent interaction permissions (#20411) | agent-interaction-lock, row-lock, outer-db | cause | Added interaction-policy row locks, including routine dispatch; reverting only those routine locks makes BAD2 pass the repro. |
| `8a8abdb7b999` | fix(recovery): retire the ledger row of an abandoned workspace save (#20502) | row-lock, outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `f4337bb5fb53` | test(evals): land the chat catalog eval harness on master (#19614) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `56aa160a4e7b` | perf(native): index heartbeat runs by company and native session (#20560) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `765ccd8691e5` | perf(chat): index chat-admission checks by company and payload issue id (#20562) | db-access-only | contributor | Changes wake/admission lock or queue pressure that can amplify a wedge, but the no-lock control shows it is not sufficient alone. |
| `d0c30e69a9ce` | fix(storage): abort a snapshot upload a restart cut off once its save attempt is superseded (#20542) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `84007892e949` | refactor: move AGENTS.md section detail to docs and rules, add a bug-fixing section (#20585) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `6ed6b0754b73` | perf(recovery): probe recovery source runs and stale-continuation runs by key (#20584) | heartbeat-runs | cleared | Heartbeat-run locking/recovery change; the same 40001 class appears on GOOD and no leaked opener stack points here. |
| `7368a0b15c2f` | fix(recovery): re-queue native runs that fail on a transient database fault before provider work (#20561) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `d5c1f48180d5` | perf(native): index the backup lease lookup by scope digest (#20571) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `c37eacbee300` | fix(native): Retry re-finalizes a saved result that ran out of finalization retries (#20578) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `1805a1d24757` | perf(workspaces): probe workspace run bindings through indexes (#20568) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `8e4c5e81b991` | perf(issues): read created-from tasks by index and inbox review waits by page (#20573) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `9b21dcbdda01` | refactor: remove SPEC docs and repoint spec citations (#20565) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `4398a723c0d7` | fix(native): settle tool callbacks and holds that a server restart orphaned (#20628) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `b93df4ca382f` | fix(chat): consume a saved chat wake whose message a completed run answered (#20689) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `a46b9ac7242b` | fix(native): wait out an ACP usage limit's reported reset, then Retry the task (#20692) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `4baff8322538` | fix(chat): never batch messages of two chat conversations into one wake (#20697) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `9574065a28a7` | fix(workspaces): hand on a proven-unchanged preparation epoch instead of abandoning it (#20736) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `f125b823f4c7` | fix(recovery): release a parent's Retry once a done child's recovered files are saved (#20728) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `4c04c20c9eaf` | fix(recovery): wake a parent whose refused completion waited on dependencies that later clear (#20803) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `6dd8611a2f50` | fix(queue): keep tool action outcomes out of the steering queue (#20582) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `0b8ba1ac9293` | fix(queue): show messages a booting run's first turn takes as sent (#20822) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `464e1de9b163` | perf(issues): decide task reads for a list in one batch (#20858) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `cda23f08ac0f` | fix(db): preserve legacy project reads during rolling upgrades (#20860) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `ffe05b1b7c15` | fix(heartbeat): retry every pre-provider lease acquisition failure and rest it on Retry (#20857) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `7e8901aa60a3` | fix(recovery): let Retry and the person's answer continue a held task with a pending decision (#20872) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `a56b648602a1` | fix(upgrade-readiness): report restartable runs and a handoff verdict that blocks only on lost work (#20910) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `b2779054d42c` | fix(issues): let a native run hand its own task to a person without cancelling itself (#20884) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `edd00526e765` | fix(native): park a response_wake with no admitted response instead of self-waking (#20935) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `228b0169bec1` | fix(dispatch): let the answer to the agent's own question continue the task it blocked on (#20931) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `9c56e5465c9f` | fix(native): keep the agent's own unanswered question open after a turn ends without a report (#20934) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `827bd21017a3` | fix(recovery): retry lost-lease preparations instead of holding them for reconciliation (#20936) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `aaf76a3ca68f` | fix(native): start the configured review stage when a native worker reports done (#20882) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `dfd2a6efcab8` | fix(native): restart a follow-up the closing server cut before it attached, instead of reattaching to its predecessor's Runner (#20979) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `8818402e7a5e` | feat(inbox): route requests to people and record personal outcomes (#20959) | row-lock, outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `2a1620f1434e` | fix(heartbeat): deliver a person's answer that waited behind a turn that closed the task (#20996) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `5a7378af563e` | fix(heartbeat): re-drive a queued run whose dispatch signal was lost after a restart (#20986) | heartbeat-runs | contributor | Changes wake/admission lock or queue pressure that can amplify a wedge, but the no-lock control shows it is not sufficient alone. |
| `1bb4dcbe4b24` | fix(routines): agents can only create authenticated webhook triggers (#21006) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `156453fe7c67` | fix(recovery): continue runs that a server restart or replacement ended, without spending the failure budget (#21019) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `a372271a403b` | fix(wake-queue): keep a task done for its delegator's comment posted during the closing run (#21032) | db-access-only | contributor | Changes wake/admission lock or queue pressure that can amplify a wedge, but the no-lock control shows it is not sufficient alone. |
| `ebaffddb0109` | fix(issues): release the outgoing assignee's never-started run on reassignment (#21030) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `940d681974ea` | fix(heartbeat): hold a queued native run while its task's previous session finishes cleanup (#21031) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `148d2b629c9e` | fix(heartbeat): renew legacy controller leases on their own connection, timed from the statement (#21042) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `424e2c648803` | fix(recovery): keep live owners' runs through an upgrade and continue replaced preparations in the restart lane (#21046) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `ad2d123dad24` | fix(recovery): count a current response-wake wait as a visible next action in I7 (#20994) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `db8848f55953` | fix(heartbeat): bound the I7 queued-run check with a resumable cursor (#21022) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `cc6728e8deb4` | fix(recovery): continue upgrade-stopped Retry runs that the sweep refused or skipped (#21108) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `704b3f4d6385` | fix(server): a card accepted while its run settles keeps one continuation (#21094) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `4e932fd178e9` | perf(attention): index the agents and review paths once for every review of a request (#21132) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `dfc510b8878e` | fix(server): hand new run starts to the replacement server during a deploy overlap (#21127) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `0f3a6a867d32` | fix(recovery): continue open agent tasks left with nothing running, pending or waiting on a person (#21139) | row-lock, outer-db, heartbeat-runs | cleared | Heartbeat-run locking/recovery change; the same 40001 class appears on GOOD and no leaked opener stack points here. |
| `b8207c4ea9a3` | fix(runner): evict finished API snapshots instead of blocking reads at the company quota (#21133) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `a4a0668a5ce0` | perf(attention): count the sidebar summary without the reads that only a card shows (#21159) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `4363a3115a80` | fix(recovery): continue any unfinished run in a fresh run from saved work (#21135) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `31c3412bbb32` | perf(db): build tx.query on first read instead of for every transaction (#21148) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `8a90aa4731f0` | fix(chat): name document revisions and link runs in replies, and record agent-started routine runs as manual (#21183) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `de675d924a25` | fix(heartbeat): stop a comment the closing run already read from reopening its finished task (#21175) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `161ef8121e8c` | perf(recovery): prepare the blocker-stall waiter read once instead of writing its SQL for every stalled task (#21201) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `334b2ae06695` | fix(recovery): continue a task blocked behind its workspace's ended writer once the hold releases (#21221) | row-lock, outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `b0233b5b3322` | fix(native): count a parent run's read of a finished child as delivery of its result (#21227) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `ade7e0643f3a` | fix(recovery): pace recovery continuations and start person-initiated work first (#21234) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `500bc694b582` | fix(recovery): keep a draining server's lease alive and end a crashed server's runs in about 2 minutes (#21238) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `1c33275ada85` | fix(heartbeat): start the new owner after reassignment away from a queued creator run (#21256) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `53608bd1d659` | fix: expose reconciliation wake reason in diagnostics (#18236) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `db802d123027` | fix(heartbeat): deliver a queued comment again unless the reading run cites it as handled (#21243) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `6cb0dd0c6bc9` | fix(recovery): continue twice-interrupted tasks and waiting follow-ups after a release swap (#21250) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `7154030ef605` | fix(heartbeat): draining/yielding servers claim no queued run, and closed tasks get no system continuation (#21258) | row-lock, outer-db | contributor | Changes wake/admission lock or queue pressure that can amplify a wedge, but the no-lock control shows it is not sufficient alone. |
| `4dc5492c2d15` | fix(recovery): retry a failed Retry run's sandbox resume failure when the sweep reaches it first (#21124) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `c6c7a61e2c36` | fix(retry): release a Retry held on a resolved decision (#21267) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `99d9e608f4cf` | fix(heartbeat): hold the new owner's run while the reassigned owner's run settles (#21301) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `61ab829d5d30` | fix(queue): another agent's comment no longer hides a pending approval (#21303) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `c73087297455` | fix(recovery): a chat turn waiting on the person is not stranded work (#21302) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `49f0030f064e` | fix(heartbeat): rank a person's joined comment first and refill free run slots (#21277) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `2483cb46c2fa` | feat(plugins): deliver configured environment to plugin Runner tasks (#21280) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `e063587eddf8` | fix(recovery): repair stale pending recovery states and tell the fresh run what the cut-off run already did (#21257) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `566843820c61` | fix(recovery): a queued continuation is not shown blocked, recent temporary failures continue, and notices say what a person can do (#21336) | row-lock, outer-db, heartbeat-runs | cleared | Heartbeat-run locking/recovery change; the same 40001 class appears on GOOD and no leaked opener stack points here. |
| `ff971149c2c6` | fix(dispatch): bound how long a queued run waits and keep a person's interrupted Retry person-first (#21349) | outer-db | contributor | Changes wake/admission lock or queue pressure that can amplify a wedge, but the no-lock control shows it is not sufficient alone. |
| `f0679ee0c7d0` | fix(recovery): bound automatic attempts per task, one deadline per interruption, and batch the invariant report's reads (#21347) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `0ec155ac310c` | fix(recovery): enqueue a fresh interruption's continuation at once and record why a folded wake did not start (#21354) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `5ede64f24765` | fix(recovery): settle an older run's saved-work hold, fold a waiting Retry into the isolated continuation, and plain recovery wording (#21348) | row-lock | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `3f030971dc0c` | fix(recovery): deliver a recorded continuation as the person's Retry run, keeping its isolation (#21378) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `ed16a5b1a89b` | fix(recovery): do not continue from a latest run read while it was still finishing (#21365) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `6917d0568da0` | fix(heartbeat): start each claimed run at once so its controller lease cannot lapse unrenewed (#21242) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `5c5a2fcebef7` | fix(dispatch): start the assigned-work sweep's continuations and count only system recovery for the recovery share (#21391) | outer-db | contributor | Changes wake/admission lock or queue pressure that can amplify a wedge, but the no-lock control shows it is not sufficient alone. |
| `1529bca5c1a4` | fix(chat): do not post a completion report that an earlier reply already gave (#21401) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `b7774a01cfc4` | fix: name activity actors and explain stopped tasks in plain words (#21406) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `e7e28ba24168` | feat(queue): show tasks waiting for an agent's slot as waiting, with their place in line (#21405) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `426e8a35dc3b` | perf(runs): read live runs in a fixed number of statements (#21417) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `08341ea134b9` | fix(queue): let board users discard agent-authored queued messages (#21458) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `89f486cdabe9` | fix(heartbeat): run one dispatch pass per agent, back off refused claims, and enforce the run limit in the claim (#21433) | outer-db | contributor | Changes wake/admission lock or queue pressure that can amplify a wedge, but the no-lock control shows it is not sufficient alone. |
| `d018a9d1cde7` | fix(queue): retain chat bindings on resolved card continuations (#20825) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `e9d7895648c3` | fix(recovery): start an overdue saved-work recovery instead of looping on no pending path (#21478) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `1a9624748033` | fix(recovery): continue a failed continuation again instead of escalating it to the board (#21394) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `3b03ac10e51a` | fix(retry): answer a refused Retry with its refusal instead of accepted (#21497) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `de80299d2c0f` | perf(recovery): check only blocked tasks whose blockers are done (#21517) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `6d8ebc4a85c5` | fix(secrets): mask secret-bound environment values in run output (#21341) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `47a2c82d3541` | fix(heartbeat): reach the previous server's live runs first after a release swap (#21450) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `cefef8f11d67` | perf(workspaces): inspect only hinted workspaces after a scoped commit (#21519) | row-lock | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `f610e6a880a6` | fix(recovery): replace a queued run the dispatcher keeps passing over instead of counting it as a pending path (#21502) | outer-db, heartbeat-runs | contributor | Changes wake/admission lock or queue pressure that can amplify a wedge, but the no-lock control shows it is not sufficient alone. |
| `ce5f10d534e0` | fix(wake-queue): start a person's saved message after a legacy run is continued from saved work (#21518) | db-access-only | contributor | Changes wake/admission lock or queue pressure that can amplify a wedge, but the no-lock control shows it is not sufficient alone. |
| `a4c570aede7b` | feat(mcp): ask an app's form questions in the task chat and send the answer back (MCP elicitation) (#21466) | agent-interaction-lock | contributor | Extends the interaction-lock surface after #20411; not needed for the repro and not independently implicated by opener stacks. |
| `a82e23582831` | fix(heartbeat): keep recovery behind people's work, guarantee a start to tasks people wait on, and admit recovery a few runs at a time (#21427) | outer-db, heartbeat-runs | cleared | Heartbeat-run locking/recovery change; the same 40001 class appears on GOOD and no leaked opener stack points here. |
| `689f3b190ed4` | fix(recovery): pause automatic recovery runs while a company's runs fail before starting (#21443) | outer-db, heartbeat-runs | cleared | Heartbeat-run locking/recovery change; the same 40001 class appears on GOOD and no leaked opener stack points here. |
| `6b9e45787fff` | fix(recovery): continue a task whose system retry was refused at claim behind a saved-work hold (#21505) | outer-db, heartbeat-runs | cleared | Heartbeat-run locking/recovery change; the same 40001 class appears on GOOD and no leaked opener stack points here. |
| `c36b96ae00ba` | fix(recovery): hold the start of queued automatic runs while a company's automatic-run brake is on (#21561) | outer-db, heartbeat-runs | cleared | Heartbeat-run locking/recovery change; the same 40001 class appears on GOOD and no leaked opener stack points here. |
| `3ae7aba6432e` | perf(db): reuse dedicated connections instead of opening one per call (#21567) | dedicated-pool | cleared | Dedicated-pool behavior was not on the pre-fix routine-dispatch path implicated by instrumentation. |
| `c1d3f90b3753` | fix(recovery): keep the resolved-dependency probes per task whatever the statistics (#21574) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `340157d1d6ec` | perf(recovery): scope run lifecycle recovery hints to the run's task graph (#21552) | agent-interaction-lock | contributor | Extends the interaction-lock surface after #20411; not needed for the repro and not independently implicated by opener stacks. |
| `f452b449fd18` | fix(recovery): stop re-checking settled native runs that cannot be released (#21590) | heartbeat-runs | cleared | Heartbeat-run locking/recovery change; the same 40001 class appears on GOOD and no leaked opener stack points here. |
| `95a6ab31e606` | feat(db): attribute work signals by caller behind a debug flag (#21640) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `9b581d689b1a` | fix(chat): report an outcome once and create no run when an earlier reply gave it (#21489) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `97a167093dd4` | fix(queue): send a message into a starting run without a cancel or recovery errors (#21661) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `dcba9628c79a` | perf(recovery): keep a finished task's settled attention settled and halve graph hint fan-out (#21676) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `f4e025a1cf74` | perf(recovery): wait for an assignee that cannot run instead of retrying its continuation every pass (#21687) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `54cde3353b11` | perf(recovery): back off assigned-work re-checks that find the same refused state (#21691) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `11b09b723453` | refactor: remove doc/execution-semantics.md and its references (#21699) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `9c230ace9448` | fix(heartbeat): settle deferred chat wakes that can never resume instead of retrying every pass (#21678) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `82b243ab078c` | perf(server): bound dedicated database connections with a fair queue (#21693) | outer-db, dedicated-pool | cleared | Dedicated-pool behavior was not on the pre-fix routine-dispatch path implicated by instrumentation. |
| `30c4d2f4a130` | perf(server): read the issue detail with fewer database statements (#21713) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `b1e70ab6dd80` | fix(db): recover prepared statements that a pooler or schema change invalidates (#21718) | dedicated-pool | cleared | Dedicated-pool behavior was not on the pre-fix routine-dispatch path implicated by instrumentation. |
| `41a3520a2f90` | fix(issues): count a blocker covered when its wake already created a queued run (#21731) | db-access-only | contributor | Changes wake/admission lock or queue pressure that can amplify a wedge, but the no-lock control shows it is not sufficient alone. |
| `c7efca1eaf1d` | perf(recovery): read an agent's own reporting chain and each pass's review waits once (#21724) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `ca23330c69b1` | fix(recovery): continue a task on its own when its saved files are permanently lost (#21541) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `83541e89ad3b` | perf(recovery): re-check only changed tasks between hourly full backstop passes (#21729) | heartbeat-runs | cleared | Heartbeat-run locking/recovery change; the same 40001 class appears on GOOD and no leaked opener stack points here. |
| `c17ef9249ddf` | fix(comments): keep saved authorization cards from blocking replies (#21744) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `eb65fc0941f6` | fix(server): turn agents' made-up-host Paperclip links into relative routes (#21762) | agent-interaction-lock | contributor | Extends the interaction-lock surface after #20411; not needed for the repro and not independently implicated by opener stacks. |
| `5b750fdf25f7` | feat(ui): add foldable sidebar subtasks with bounded refreshes (#21649) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `e6562755e163` | fix(issues): cover a blocked issue whose own run is queued after its blockers finish (#21770) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `62033b9994db` | fix(qa): schedule recovered cleanup promptly and wait for task panels (#21660) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `531db3c10b09` | perf(db): keep dedicated connections for the next burst (#21769) | dedicated-pool | cleared | Dedicated-pool behavior was not on the pre-fix routine-dispatch path implicated by instrumentation. |
| `cec8c2b3f46b` | perf(recovery): name the run or task in run writers' recovery hints instead of the company (#21765) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `b4f71fc27661` | perf(recovery): stop re-checking settled workspace flags and snapshot ledger rows every pass (#21795) | row-lock, heartbeat-runs | cleared | Heartbeat-run locking/recovery change; the same 40001 class appears on GOOD and no leaked opener stack points here. |
| `da8cfda42e49` | perf(recovery): stop counting a run start as a change to every task of its agent (#21831) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `b4fa1c7fb1c9` | perf(recovery): load changed rows, not every task, for company hints, boots and reconnects (#21872) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `5561a4068cd0` | fix(recovery): keep a running run visible when a dropped continuation is newer (#21907) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `9de343b3fe2e` | perf(recovery): keep a repeatedly deferring task's saved row; stop agent settlement from re-checking its backlog (#21905) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `20b0d4e5a51f` | fix(wake-queue): reopen a finished task for a person's comment merged into a system wake (#21914) | db-access-only | contributor | Changes wake/admission lock or queue pressure that can amplify a wedge, but the no-lock control shows it is not sufficient alone. |
| `4da6902cb351` | fix(dispatch): start work on a task tree a person created in the person tier (#21916) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `93111b175ba0` | fix(wake-queue): keep the child-completion reason when a person's comment merges into its held wake (#21918) | db-access-only | contributor | Changes wake/admission lock or queue pressure that can amplify a wedge, but the no-lock control shows it is not sufficient alone. |
| `b2b2c1e60b62` | fix(issues): release a done blocker whose ended run already finalized (#21948) | heartbeat-runs | cleared | Heartbeat-run locking/recovery change; the same 40001 class appears on GOOD and no leaked opener stack points here. |
| `9911b7052f60` | Expose continuation retry keys and preserve account-repair resumes (#22046) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `02ee538be91f` | feat(github): steer active reviews when new messages arrive (#22066) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `f05b90508abc` | refactor(core): remove retired compatibility paths (#22055) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `ce27dde855d8` | Start onboarding in chat and defer execution until the user chooses work (#22077) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `bf55063567c4` | fix(server): keep chat titles current and space verification retries (#22102) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `ea154ce55e6e` | Add bulk keyed issue document reads for native helpers (#22105) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `43b2d8be226e` | feat(dashboard): add an experimental areas and responsibilities dashboard (#22069) | row-lock, outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `a665ed6a1b99` | fix(recovery): wait out a sandbox provider outage with no Retry (#22139) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `1c556d534040` | fix(native): never rest a task blocked on the agent's own blocker (#22140) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `da306ac2da34` | fix(routines): preserve the manual caller during execution dispatch (#22177) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `2a43fe3e3444` | feat(telemetry): add company_id to Cloud direct events from background work (#22183) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `adb2bcf89681` | fix(connectors): activate plugin connectors with agent grants and no sign-in (#22201) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `33fac97cad5d` | feat(routines): ship the redesigned routine page and let live webhooks be tested again (#22205) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `d702f567bcf3` | fix(recovery): keep a task's lock while its run's executor still settles it (#22248) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `443471482483` | Fix sidebar Recents task order and archive visibility (#22251) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `d4b7ae55322a` | fix(tasks): require merged PR deliverables before native completion (#22244) | row-lock | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `75ae377438c2` | feat(ui): offer to cancel active subtasks (#22228) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `92dbf39e6ff0` | feat(analytics): attribute agent work and onboarding steps to a person on Cloud (#22260) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `067f7a0815c8` | feat(telemetry): send product lifecycle events and agent run failure cause (#22250) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `f324238f73c1` | Move fresh issue run and receipt writes into wake-queue (#22266) | db-access-only | contributor | Changes wake/admission lock or queue pressure that can amplify a wedge, but the no-lock control shows it is not sufficient alone. |
| `eca7f8577855` | Admit saved task comments with the fresh issue run (#22268) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `ebb98120dc13` | Own the issue admission lock and dispatch after commit in wake-queue (#22272) | row-lock, outer-db | contributor | Changes wake/admission lock or queue pressure that can amplify a wedge, but the no-lock control shows it is not sufficient alone. |
| `d23a690cdf94` | refactor: share the board queue snapshot and lock in wake-queue (#22273) | row-lock | contributor | Changes wake/admission lock or queue pressure that can amplify a wedge, but the no-lock control shows it is not sufficient alone. |
| `8af66f48e9a3` | Admit explicit queued steering with durable acknowledgement in wake-queue (#22276) | row-lock, outer-db | contributor | Changes wake/admission lock or queue pressure that can amplify a wedge, but the no-lock control shows it is not sufficient alone. |
| `f0caee6f95a4` | Use one automatic goal steering decision for task comments (#22277) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `5506359bbbde` | perf(wake-queue): skip recovery lookup when no saved receipt can be adopted (#22279) | row-lock, outer-db | contributor | Changes wake/admission lock or queue pressure that can amplify a wedge, but the no-lock control shows it is not sufficient alone. |
| `3dc6ccd8d814` | perf(wake-queue): reuse the task row locked by admission (#22280) | row-lock, outer-db | contributor | Changes wake/admission lock or queue pressure that can amplify a wedge, but the no-lock control shows it is not sufficient alone. |
| `90d985b8b919` | perf(heartbeat): skip unused session and holder reads for queued input (#22282) | outer-db | cleared | Touched row-lock or DB-service plumbing, but audited call sites either use the transaction executor or run outside a lock-holding transaction. |
| `1355f93546b4` | fix(dispatch): schedule a clean loop-limit continuation with its person's work (#22312) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `503268b80669` | perf(wake-queue): preflight task admission without loading execution context (#22289) | outer-db | contributor | Changes wake/admission lock or queue pressure that can amplify a wedge, but the no-lock control shows it is not sufficient alone. |
| `7ffc58a61298` | refactor(wake-queue): enforce recovery before task admission (#22292) | outer-db | contributor | Changes wake/admission lock or queue pressure that can amplify a wedge, but the no-lock control shows it is not sufficient alone. |
| `c55de053f5fd` | perf(wake-queue): skip detailed recovery reads on tasks without history (#22290) | outer-db | contributor | Changes wake/admission lock or queue pressure that can amplify a wedge, but the no-lock control shows it is not sufficient alone. |
| `b7319eb581ad` | feat(routines): let agents list and change their person's routines in plain terms (#22274) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `575ef1257556` | feat(responsibilities): file company skills under responsibilities (#22275) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `b7177db6aada` | fix(telemetry): report a Paperclip runner agent's underlying harness as adapter_type (#22324) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |
| `87ef7097b664` | refactor(wake-queue): own blocked admission deferral (#22332) | outer-db | contributor | Changes wake/admission lock or queue pressure that can amplify a wedge, but the no-lock control shows it is not sufficient alone. |
| `6be53f0831fe` | fix(issues): keep a held task blocked when its agent tries to resume it (#22245) | db-access-only | cleared | DB-area change without a new outer-pool-in-transaction/row-lock interleaving pattern in the inspected diff. |

## Upstream status

- Upstream PR [paperclipai/paperclip#21208](https://github.com/paperclipai/paperclip/pull/21208), head `3f167489b42c62e0e8b4da6dc5f6eed9a8d26c30`, remains the correct upstream fix for routine dispatch. It was not merged into the upstream master ref available in the local fetch (`upstream-master-latest` / `23ca89e376` when checked).
- Upstream master still had the decision `create_issue` outer-pool call at `server/src/services/decisions.ts:507/552`.
- Related upstream issue [paperclipai/paperclip#21728](https://github.com/paperclipai/paperclip/issues/21728) describes the agent-authored parented routine case.

## Draft upstream comment (not posted)

> We reproduced #21728 as a client-side self-deadlock, not a PostgreSQL-detectable deadlock. In the 2026.1202 line `dispatchRoutineRun` opens a transaction, locks the routine row, and `assertAgentInteraction(..., parentIssueId, lock: true)` locks the parent issue row. The same transaction then calls `issueService(db).create`; because that service is bound to the outer pool, issue creation uses different connection(s). Those nested inserts/checks wait for the parent row already locked by the outer transaction, while the outer transaction waits for the nested work. The holder is idle-in-transaction (`ClientRead`), so PostgreSQL does not kill it.
>
> A black-box PostgreSQL 17 repro with one agent-authored parented routine wedged the 1202 line (first idle-in-transaction >10s at ~18s, health checks timed out) and did not wedge 1117. Changing only the routine `lock: true` interaction checks to unlocked checks made 1202 pass. Instrumenting transaction openers named `dispatchRoutineRun`; nested openers were `issueService.create`, accounting snapshot, and wake admission.
>
> PR #21208's split fixes the routine side in our fork's bounded-pool regression tests (12/12 red before, green after). While hardening the backport we also found two races in the split itself: post-wakeup recording must lock the routine before the trigger, and it must not rewrite a scheduler-claimed nextRunAt after a concurrent schedule edit. While auditing the class we also found the same pattern in decision execution: `create_issue` locks `effect.draft.parentId ?? target.id` and then `issueService(db).create` runs without the active transaction. Upstream master still appears to have that call. The minimal decision fix is to pass the active `tx` as the third argument to `svc.create`; the complete one-connection proof also needs transaction-scoped authorization plus settings/assignability reads on that executor.
