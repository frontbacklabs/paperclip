# Manual issue prefix change and reversal

Preparation only. Each change of direction needs separate approval. The fixture creates and removes its own PostgreSQL cluster. The repository runs no prefix change on startup or during schema migration.

## Reproduce the isolated test

On Linux, use a non-root account with workspace dependencies installed, the shared package and plugin SDK built, and PostgreSQL 17 server and client binaries on PATH. From the repository root run

```sh
sh server/scripts/prefix-rekey/rehearse.sh
```

The launcher discards inherited connection settings. It creates a private directory and a Unix socket with TCP disabled. The test checks the server version and data directory before applying the existing schema. Only synthetic records enter the fixture. Each direction uses a separate restore database. The launcher removes dumps, mappings and the cluster on exit. If the process dies, isolate the leftover private directory and verify its postmaster and ownership before cleanup.

The fixture compares both tables in memory. Size a real operation independently and use database-side snapshot tables and set differences at scale. The fixture's time limits and its local trust authentication apply to the disposable test only.

## Approval and preflight

1. Record the exact release, database identity, expected company UUID, exact name, current prefix, destination, approved number set and counter in restricted change records. Obtain independent review of the compatibility build first. The private operator setting is `PAPERCLIP_ISSUE_PREFIX_ALIASES`. Its complete synthetic example is `11111111-1111-4111-8111-111111111111:AAA:BBB`. Omission disables it. Supply one lower-case UUID and two distinct three-letter uppercase prefixes. Verify the UUID directly. A name is only a cross-check.
2. Before enabling the binding, fence provisioning and prefix changes. Check case-insensitive ownership across all companies and issue keys. Deploy the compatibility build and identical setting to every reader, writer, CLI importer and worker. Retire stale instances. Confirm both keys resolve to the same authorized UUID and unrelated actors cannot read or write it. Verify comment writes, references, exact search, board paths, query and anchor retention using controlled probes. Keep both prefixes reserved during rollback. Stop on version skew, lookup ambiguity, stale clients or unexpected scope.
3. Obtain an independent decision for the data change, a maintenance window and a recovery owner. Review row counts, write volume, available space, replication lag, trigger effects and lock impact. The table locks below block writes across tenants. Drain traffic, background jobs, agents, importers, company creation and rename, tenant repair, direct database writers and all open write transactions. Verify the drain with the database activity and lock views. Stop if the window cannot cover the global write pause.
4. Use a temporary operator role with CONNECT, schema USAGE, TEMP, complete SELECT on companies and issues, UPDATE on both tables sufficient for row and table locks, and permission to see all rows and relevant lock activity. Check row security, search path and triggers. Use separate authorized backup and restore roles with complete read access and isolated restore privileges. Restrict access to the audit store. Remove temporary access after verification.
5. While drained, take a consistent full backup with the approved PostgreSQL tools. Record its checksum, size, recovery point, schema version and protected location. Verify the checksum and contents, restore into a separate isolated empty database with errors fatal, and compare schema, complete company rows and issue rows against the drained source. Check the restore independently. Stop on any discrepancy. Keep a protected copy for recovery.

## Single transaction

Use one dedicated session. Disable automatic retries. Treat every failed assertion, timeout, connection loss or unexpected affected count as a stop. Use the guarded sequence in `rehearse.mts` as a review reference. Supply the approved values through private bound parameters. Never use the example data as a target.

1. Begin at READ COMMITTED. Set local lock, statement and idle-in-transaction timeouts within the approved window. The rehearsal uses 3, 10 and 15 seconds respectively. Select the company by UUID FOR UPDATE and require exactly one row. Lock companies and issues in SHARE ROW EXCLUSIVE mode in that order. A company row alone cannot fence another company's insert or a direct issue writer. Use new statements for all validation after acquiring the locks.
2. Snapshot the full contents of both tables into transaction-local temporary tables. Compare fresh state with the verified baseline. Check the exact UUID, name and uppercase source prefix. Require a distinct free destination and no other company claiming either prefix under case folding. Reject foreign keys using either prefix, malformed or ambiguous keys, repeated numbers and any partial null pair. Require every numbered row to have a positive number and the exact source prefix, hyphen and decimal number with no padding. Include hidden, archived and numbered conversation rows. Preserve gaps and allow null number plus null identifier only for verified standing chats. Require the counter to equal the maximum number, or zero for an empty set.
3. Capture the locked company record, counter, counts and the complete sorted mapping of UUID, number, old key and proposed key, including nulls. Export from this same session to an encrypted operator-only location outside the database and repository. Use an exclusive new file with mode 0600 in a 0700 directory, verify a checksum and read back the full mapping. Record the direction, revision and transaction identity privately. Abort if this exceeds the idle budget or fails verification.
4. Update only the target company's issue_prefix, guarded by UUID and exact source, and require one affected row. Set only identifier on that company's rows with non-null issue_number to destination concatenated with a hyphen and the number cast to text. Require exactly the captured numbered count. Preserve all free text, stored mentions, audit records, counters, UUIDs and timestamps.
5. Build the expected snapshots by applying only those two substitutions to the pre-images. Require zero rows from EXCEPT ALL in both directions between expected and actual contents for each table. Check all UUID and number pairs, null rows, counts, exact keys, foreign ownership, unchanged counter and unchanged other companies again. On any mismatch roll back and verify the pre-image. Commit once after all checks pass. Record the outcome and post-commit counts.

## Writers and recovery

The service create and portability import paths lock the company and reserve numbers in the transaction. The headless batch, grouped post, scheduled insert and CLI worktree paths obtain the current prefix with the counter update. The rehearsal checks an actual create waiting on the company transaction in each direction using pg_blocking_pids. It tests a competing prefix update against the table fence. Require the drain even with these protections. Direct writes, old binaries, unnumbered chats, stale previews and maintenance tools may bypass some of the allocator checks.

After commit, use a fresh connection to verify the mapping. Refresh company and issue caches, board bootstrap, search indexes, status cards and clients. Check both spellings, history links, access boundaries and audit logs. Resume writers in stages. Verify that the first newly allocated number is the latest counter plus one. Monitor conflicts, failed lookups, authorization failures and replica lag.

For a reversal, keep compatibility active, drain again, take and verify another backup, and repeat the entire locked procedure with the directions exchanged. Generate a new mapping from current rows including intervening imports and creates. Preserve the newest counter and all newer work. Check both spellings again and verify the next number. Treat alias retirement as a separate decision.

If commit status is uncertain, keep the fence, reconnect and compare against both complete snapshots and the transaction audit before taking any action. If neither matches, stop and escalate to the recovery owner. Restore a backup or point-in-time image only into an isolated recovery database. Reconcile differences by UUID with any subsequent writes under separate review. Never replace the active database with the older snapshot.
