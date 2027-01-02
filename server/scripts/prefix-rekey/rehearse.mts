import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { applyPendingMigrations, createDb, type Db } from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { issueService } from "../../src/services/issues.js";
import { companyService } from "../../src/services/companies.js";

const lab = process.env.PGHOST;
assert.ok(lab && /^\/tmp\/prefix-test\.[a-zA-Z0-9]{8}$/.test(lab));
assert.equal(process.env.PGDATA, lab + "/data");
assert.equal(process.env.DATABASE_URL, undefined);
assert.equal(statSync(lab).mode & 0o777, 0o700);
const owner = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const url = "postgres:///sample";
const db = createDb(url);
type Connection = Pick<Db, "execute">;
type Prefix = "AAA" | "BBB";
type Checkpoint = "after-company" | "after-both";
type Snapshot = Awaited<ReturnType<typeof snapshot>>;

async function snapshot(conn: Connection) {
  // Preserve timestamp precision by serializing the complete rows in PostgreSQL.
  const companies = await conn.execute(sql`select row_to_json(c) as row from companies c order by id`);
  const issues = await conn.execute(sql`select row_to_json(i) as row from issues i order by id`);
  return { companies: companies.map(c => c.row), issues: issues.map(i => i.row) } as {
    companies: { id: string; name: string; issue_prefix: string; issue_counter: number }[];
    issues: { id: string; company_id: string; identifier: string | null; issue_number: number | null;
      conversation_agent_id: string | null }[];
  };
}

async function backup(prefix: Prefix) {
  const current = await snapshot(db);
  const dump = lab + "/" + prefix + ".dump";
  execFileSync("pg_dump", ["-Fc", "-f", dump, "sample"]);
  execFileSync("pg_restore", ["--exit-on-error", "--single-transaction", "-d", "restored", dump]);
  const restored = createDb("postgres:///restored");
  try {
    assert.deepEqual(await snapshot(restored), current);
    assert.equal(statSync(dump).mode & 0o077, 0);
    console.log(prefix, "backup and separate restore verified", current.issues.length, "issues");
    return current;
  } finally {
    await restored.$client.end();
  }
}

function validate(state: Snapshot, source: Prefix, destination: Prefix) {
  const company = state.companies.find(row => row.id === owner);
  assert.ok(company && company.name === "Sample" && company.issue_prefix === source, "identity drift");
  const reserved = new Set([source, destination]);
  assert.ok(state.companies.every(row => row.id === owner || !reserved.has(row.issue_prefix.toUpperCase() as Prefix)),
    "prefix collision");
  const numbered = state.issues.filter(row => row.company_id === owner && row.issue_number !== null);
  const numbers = new Set(numbered.map(row => row.issue_number!));
  assert.equal(numbers.size, numbered.length, "duplicate number");
  const mapping = [];
  for (const issue of state.issues) {
    const { identifier, issue_number: n } = issue;
    if (issue.company_id !== owner) {
      assert.ok(!identifier || !reserved.has(identifier.split("-")[0]!.toUpperCase() as Prefix), "key collision");
      continue;
    }
    if (n === null) {
      assert.ok(identifier === null && issue.conversation_agent_id, "invalid chat");
    } else {
      assert.ok(n > 0 && identifier === source + "-" + n, "key drift");
    }
    mapping.push({ id: issue.id, number: n, old: identifier, next: n === null ? null : destination + "-" + n });
  }
  assert.equal(company.issue_counter, Math.max(0, ...numbers), "counter drift");
  return { company, mapping, count: numbers.size };
}

async function rekey(source: Prefix, hooks: {
  approved?: Snapshot;
  abort?: { checkpoint: Checkpoint; error: Error };
  locked?: (pid: number) => Promise<void>;
  shortWait?: boolean;
} = {}) {
  const destination = source === "AAA" ? "BBB" : "AAA";
  return db.transaction(async tx => {
    await tx.execute(hooks.shortWait ? sql`set local lock_timeout = '300ms'` : sql`set local lock_timeout = '3s'`);
    await tx.execute(sql`set local statement_timeout = '10s'`);
    await tx.execute(sql`set local idle_in_transaction_session_timeout = '15s'`);
    const [lock] = await tx.execute(sql`select pg_backend_pid() as pid from companies where id = ${owner} for update`);
    assert.ok(lock);
    // Fence prefix phantoms and writers which bypass the per-company allocator.
    await tx.execute(sql`lock table companies, issues in share row exclusive mode`);
    const before = await snapshot(tx);
    const { company, mapping, count } = validate(before, source, destination);
    assert.ok(hooks.approved, "verified restore required");
    assert.deepEqual(before, hooks.approved, "drift since backup");
    assert.ok(count > 0, "expected numbered issues to change");
    const attempt = hooks.abort?.checkpoint ?? "commit";
    const filename = `${source}-${attempt}.json`;
    const file = lab + "/" + filename;
    writeFileSync(file, JSON.stringify({ company, mapping }), { mode: 0o600, flag: "wx" });
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { company, mapping });
    console.log(filename, "mode=0600 verified");

    const changed = await tx.execute(sql`update companies set issue_prefix = ${destination}
      where id = ${owner} and issue_prefix = ${source} returning id`);
    assert.equal(changed.length, 1);
    assert.equal(changed[0]?.id, owner);
    if (hooks.abort?.checkpoint === "after-company") throw hooks.abort.error;
    if (hooks.locked) await hooks.locked(Number(lock.pid));
    const updated = await tx.execute(sql`update issues set identifier = ${destination} || '-' || issue_number::text
      where company_id = ${owner} and issue_number is not null returning id`);
    assert.equal(updated.length, count);
    const after = await snapshot(tx);
    const expected = structuredClone(before);
    expected.companies.find(row => row.id === owner)!.issue_prefix = destination;
    const keys = new Map(mapping.map(pair => [pair.id, pair.next]));
    for (const row of expected.issues) {
      if (keys.has(row.id)) row.identifier = keys.get(row.id)!;
    }
    assert.deepEqual(after, expected);
    validate(after, destination, source);
    console.log(`${source} -> ${destination} verified writes companies=${changed.length} issues=${updated.length} checkpoint=${attempt}`);
    if (hooks.abort?.checkpoint === "after-both") throw hooks.abort.error;
    console.log(source, "->", destination, "precommit full equality", { count, chats: mapping.length - count,
      counter: company.issue_counter, companies: after.companies.length, mode: "0600" });
    return company.issue_counter;
  }, { isolationLevel: "read committed" });
}

async function verifyRollback(source: Prefix, approved: Snapshot, checkpoint: Checkpoint) {
  // Only this attempt's sentinel can satisfy the checkpoint, even if an earlier error has the same message.
  const error = new Error(`forced abort ${source} ${checkpoint}`);
  await assert.rejects(
    () => rekey(source, { approved, abort: { checkpoint, error } }),
    cause => cause === error,
  );

  const observer = createDb(url);
  try {
    const restored = await observer.transaction(tx => snapshot(tx), {
      isolationLevel: "repeatable read", accessMode: "read only",
    });
    assert.deepEqual(restored, approved);
    const counter = restored.companies.find(row => row.id === owner)!.issue_counter;
    console.log(`${source} ${checkpoint} fresh connection preimage matched`,
      `companies=${restored.companies.length} issues=${restored.issues.length} counter=${counter}`);
  } finally {
    await observer.$client.end();
  }
}

async function expectAbort(label: string, reason: RegExp, action: () => Promise<unknown>) {
  const before = await snapshot(db);
  await assert.rejects(action, error => {
    const cause = (error as Error).cause ?? error;
    assert.match(String(cause), reason);
    return true;
  });
  assert.deepEqual(await snapshot(db), before);
  console.log("aborted", label, "full snapshot unchanged");
}

async function rejectedStates() {
  await db.transaction(async holder => {
    await holder.execute(sql`select id from companies where id = ${owner} for update`);
    await expectAbort("row contention", /lock timeout/, () => rekey("AAA", { shortWait: true }));
  });
  for (const [label, mutate, repair, rejectLookup] of [
    ["prefix collision", sql`update companies set issue_prefix='bbb' where id=${other}`,
      sql`update companies set issue_prefix='OTH' where id=${other}`, true],
    ["key collision", sql`update issues set identifier='bbb-1' where company_id=${other}`,
      sql`update issues set identifier='OTH-1' where company_id=${other}`, true],
    ["duplicate number", sql`insert into issues(company_id,title,issue_number) values (${owner},'duplicate',1)`,
      sql`delete from issues where title='duplicate'`, true],
    ["key drift", sql`update issues set identifier='AAA-7' where identifier='AAA-1'`,
      sql`update issues set identifier='AAA-1' where identifier='AAA-7'`, true],
    ["counter drift", sql`update companies set issue_counter=99 where id=${owner}`,
      sql`update companies set issue_counter=4 where id=${owner}`, false],
    ["identity drift", sql`update companies set name='Changed' where id=${owner}`,
      sql`update companies set name='Sample' where id=${owner}`, false],
    ["invalid chat", sql`update issues set identifier='AAA-8' where issue_number is null`,
      sql`update issues set identifier=null where issue_number is null`, false],
  ] as const) {
    await db.execute(mutate);
    await expectAbort(label, new RegExp(label), () => rekey("AAA"));
    if (rejectLookup) {
      for (const key of ["AAA-1", "BBB-1"]) assert.equal(await service.getByIdentifier(key), null);
    }
    await db.execute(repair);
  }
  for (const prefix of ["aaa", "BBB"]) {
    await expectAbort("reserved rename " + prefix, /Reserved issue prefix/,
      () => companyService(db).update(other, { issuePrefix: prefix }));
  }
}

const service = issueService(db);
const create = (title: string) => service.create(owner, { title });
async function blockedBy(pid: number) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const [wait] = await db.execute(sql`select wait_event, query from pg_stat_activity
      where ${pid}::int = any(pg_blocking_pids(pid)) and wait_event_type='Lock'`);
    if (wait) {
      console.log("observed blocked writer", wait.wait_event, String(wait.query).slice(0, 72));
      return;
    }
    await delay(25);
  }
  assert.fail("no blocked backend");
}

async function exercise(source: Prefix) {
  const destination = source === "AAA" ? "BBB" : "AAA";
  const prior = await Promise.all([create("before 1"), create("before 2")]);
  const numbers = prior.map(row => row.issueNumber!).sort((a, b) => a - b);
  assert.equal(numbers[1], numbers[0]! + 1);
  console.log(source, "concurrent before", prior.map(row => row.identifier));
  const approved = await backup(source);
  await db.execute(sql`update companies set name='Changed' where id=${other}`);
  await expectAbort("post-backup drift", /drift since backup/, () => rekey(source, { approved }));
  await db.execute(sql`update companies set name='Another' where id=${other}`);
  await verifyRollback(source, approved, "after-company");
  await verifyRollback(source, approved, "after-both");
  let pending: ReturnType<typeof create> | undefined;
  const counter = await rekey(source, { approved, locked: async pid => {
    await expectAbort("concurrent prefix claim", /lock timeout/, () => db.transaction(async tx => {
      await tx.execute(sql`set local lock_timeout = '300ms'`);
      await tx.execute(sql`update companies set issue_prefix = ${destination.toLowerCase()} where id = ${other}`);
    }));
    pending = create("blocked");
    await blockedBy(pid);
  } });
  const resumed = await pending;
  assert.equal(resumed?.identifier, destination + "-" + (counter + 1));
  const next = await create("after");
  assert.equal(next.identifier, destination + "-" + (counter + 2));
  console.log("resumed", resumed.identifier, "after", next.identifier);
  const state = await snapshot(db);
  const { mapping } = validate(state, destination, source);
  for (const pair of mapping) {
    if (!pair.old || !pair.next) continue;
    for (const key of [pair.old, pair.next]) assert.equal((await service.getByIdentifier(key))?.id, pair.id);
  }
  console.log("both keys verified across current UUID set", mapping.length);
}

async function seed() {
  await db.execute(sql`insert into companies(id,name,issue_prefix,issue_counter)
    values (${owner},'Sample','AAA',4), (${other},'Another','OTH',1)`);
  await db.execute(sql`insert into issues(company_id,title,issue_number,identifier,hidden_at) values
    (${owner},'Historical AAA-1',1,'AAA-1',null), (${owner},'Hidden',3,'AAA-3',now()),
    (${other},'Another',1,'OTH-1',null)`);
  await db.execute(sql`with agent as (insert into agents(company_id,name) values (${owner},'Sample') returning id)
    insert into issues(company_id,title,issue_number,identifier,conversation_agent_id,
      conversation_user_id,conversation_state,assignee_agent_id)
    select ${owner}, title, n, identifier, agent.id, participant, 'active', agent.id from agent
      cross join (values ('Standing chat',null,null,'one'),('Numbered conversation',4,'AAA-4','two'))
      as chats(title,n,identifier,participant)`);
  console.log("seed: gap 2, hidden 3, numbered conversation 4, null chat, unrelated company");
}

try {
  const [check] = await db.execute(sql`select current_setting('data_directory') as dir,
    current_setting('server_version_num')::int / 10000 as major, inet_server_addr() as addr`);
  assert.equal(check?.dir, lab + "/data");
  assert.equal(check.major, 17);
  assert.equal(check.addr, null);
  await applyPendingMigrations(url);
  await seed();
  await rejectedStates();
  const companies = companyService(db);
  const created = await Promise.all(["AAA", "BBB", "bbb"].map(name => companies.create({ name })));
  const assigned = created.map(company => company.issuePrefix.toUpperCase());
  assert.equal(new Set(assigned).size, 3);
  assert.ok(assigned.every(prefix => prefix !== "AAA" && prefix !== "BBB"));
  console.log("concurrent company allocation", assigned);
  await exercise("AAA");
  const imported = {
    id: "33333333-3333-4333-8333-333333333333", ref: "sample", title: "Imported AAA-1",
    projectId: null, projectWorkspaceId: null, description: null, assigneeAgentId: null,
    status: "todo" as const, priority: "medium" as const, billingCode: null,
    assigneeAdapterOverrides: null, executionWorkspaceSettings: null, labelIds: [],
    monitorNotes: null, monitorScheduledBy: null,
  };
  await db.execute(sql`update issues set identifier='aaa-9' where company_id=${other}`);
  await expectAbort("reserved import", /Conflicting issue prefix/, () => service.importIssues(owner, [imported]));
  await expectAbort("reserved create", /Conflicting issue prefix/, () => create("collision"));
  await db.execute(sql`update issues set identifier='OTH-1' where company_id=${other}`);
  await service.importIssues(owner, [imported]);
  assert.equal((await service.getByIdentifier("AAA-9"))?.id, imported.id);
  console.log("intervening import BBB-9 verified through AAA-9");
  execFileSync("dropdb", ["restored"]);
  execFileSync("createdb", ["restored"]);
  await exercise("BBB");
  console.log("PASS reversal included intervening creates");
} finally {
  await db.$client.end({ timeout: 3 });
}
