import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const guard = fileURLToPath(new URL("./check-fork-wins.mjs", import.meta.url));
const section = "## Fork-wins rules (upstream sync guardrails)";
const title = "Keep the fork fix.";

const fixEntry = {
  id: "keep-fix",
  title,
  files: { "fix.ts": [{ scope: "keepFix", text: "keepThis()" }] },
  tests: { "fix.test.ts": ["keeps the fix"] },
};

function fixture(t, { rules, entries, source, tests, extraFiles = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fork-wins-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "AGENTS.md"), `
## Earlier instructions
1. **Unrelated rule.**

${section}
### \`keep-fix\`: ${title}
_Formerly rule 1._
Regression coverage: \`fix.test.ts\`.
${rules ?? ""}
## Later instructions
99. **Another unrelated rule.**
`);
  writeFileSync(join(dir, "fork-wins.manifest.json"), JSON.stringify(entries ?? [fixEntry]));
  writeFileSync(join(dir, "fix.ts"), source ?? "function keepFix() {\n  keepThis();\n}\n");
  writeFileSync(join(dir, "fix.test.ts"), tests ?? 'it("keeps the fix", () => {});\n');
  for (const [file, content] of Object.entries(extraFiles)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
  const { status, stdout, stderr, error } = spawnSync(process.execPath, [guard], { cwd: dir, encoding: "utf8" });
  if (error) throw error;
  return { status, stdout, stderr };
}

test("passes when rules, scoped symbols, and tests are present", (t) => {
  const { status, stdout, stderr } = fixture(t);
  assert.deepEqual({ status, stdout, stderr }, {
    status: 0, stdout: `FORK-WINS OK keep-fix "${title}"\n`, stderr: "",
  });
});

test("fails with the rule name if a scoped literal is missing from its function", (t) => {
  const { status, stderr } = fixture(t, {
    source: "function keepFix() {}\nfunction other() { keepThis(); }\n",
  });
  assert.equal(status, 1);
  assert.match(stderr, /FORK-WINS FAIL keep-fix "Keep the fork fix\.": missing literal "keepThis\(\)" in keepFix \(fix\.ts\)/);
});

test("fails if the exact test title is missing", (t) => {
  const { status, stderr } = fixture(t, {
    tests: '// it("keeps the fix", () => {});\nit("keeps the fix today", () => {});\n',
  });
  assert.equal(status, 1);
  assert.match(stderr, /FORK-WINS FAIL keep-fix "Keep the fork fix\.": missing test title "keeps the fix" \(fix\.test\.ts\)/);
});

test("finds scoped literals after multiline destructured parameters", (t) => {
  const { status, stderr } = fixture(t, {
    source: `
const reader = {
  async keepFix({
    nested: { value } = { value: "a ) in the default" },
    select = (entry) => entry,
  }) {
    keepThis();
  },
};
`,
  });
  assert.equal(status, 0, stderr);
});

test("accepts a parameterized test's literal title template", (t) => {
  const { status, stderr } = fixture(t, {
    tests: "it.each([\n  { value: true },\n])(\n  `keeps the fix`, () => {});\n",
  });
  assert.equal(status, 0, stderr);
});

test("does not count skipped or todo tests as regression coverage", (t) => {
  const disabled = ["skipped it", "todo it", "skipped test", "todo test", "skipped by suite"];
  const { status, stderr } = fixture(t, {
    entries: [{
      id: "keep-fix",
      title,
      files: { "fix.ts": ["keepThis()"] },
      tests: { "fix.test.ts": [...disabled, "enabled sibling"] },
    }],
    tests: `
it.skip("skipped it", () => {});
it.todo("todo it");
test.skip.each([1])("skipped test", () => {});
test.todo("todo test");
describe.skip("disabled suite", () => {
  describe("nested suite", () => {
    it("skipped by suite", () => {});
  });
});
it("enabled sibling", () => {});
`,
  });
  assert.equal(status, 1);
  for (const name of disabled) assert.ok(stderr.includes(`missing test title "${name}"`), stderr);
  assert.ok(!stderr.includes('missing test title "enabled sibling"'), stderr);
});

test("fails if a documented regression test file is not in the manifest", (t) => {
  const { status, stderr } = fixture(t, {
    entries: [{ id: "keep-fix", title, files: { "fix.ts": ["keepThis()"] }, tests: {} }],
  });
  assert.equal(status, 1);
  assert.match(stderr, /FORK-WINS FAIL keep-fix "Keep the fork fix\.": documented regression test file is not listed in manifest \(fix\.test\.ts\)/);
});

test("fails if an AGENTS rule has no manifest entry", (t) => {
  const { status, stderr } = fixture(t, { rules: "### `another-rule`: One more rule." });
  assert.equal(status, 1);
  assert.match(stderr, /FORK-WINS FAIL another-rule "One more rule\.": missing manifest entry/);
});

test("fails if a manifest entry has no AGENTS rule", (t) => {
  const { status, stderr } = fixture(t, { entries: [fixEntry, { id: "orphan-rule", title: "Orphan rule." }] });
  assert.equal(status, 1);
  assert.match(stderr, /FORK-WINS FAIL orphan-rule "Orphan rule\.": manifest entry has no matching rule/);
});

test("fails if the manifest and AGENTS rule titles differ", (t) => {
  const { status, stderr } = fixture(t, { entries: [{ id: "keep-fix", title: "Retitled rule." }] });
  assert.equal(status, 1);
  assert.match(stderr, /FORK-WINS FAIL keep-fix "Keep the fork fix\.": manifest title mismatch: "Retitled rule\."/);
});

test("rejects duplicate rule slugs in AGENTS", (t) => {
  const { status, stderr } = fixture(t, { rules: "### `keep-fix`: Different title." });
  assert.equal(status, 1);
  assert.match(stderr, /FORK-WINS FAIL keep-fix .*duplicate rule slug/);
});

test("rejects duplicate manifest ids", (t) => {
  const { status, stderr } = fixture(t, { entries: [fixEntry, fixEntry] });
  assert.equal(status, 1);
  assert.match(stderr, /FORK-WINS FAIL keep-fix .*duplicate manifest id/);
});

test("rejects missing or malformed slugs alongside valid rules", (t) => {
  for (const rules of ["### Missing.", "### ``: Empty.", "### `Bad_id`: Invalid.", "### `two--words`: Invalid."]) {
    const { status, stderr } = fixture(t, { rules });
    assert.equal(status, 1, rules);
    assert.match(stderr, /missing or malformed slug heading/);
  }
});

test("rejects missing or malformed manifest ids", (t) => {
  for (const id of [undefined, 1, "bad-id-", "Bad"]) {
    const { status, stderr } = fixture(t, { entries: [fixEntry, { id, title }] });
    assert.equal(status, 1);
    assert.match(stderr, /valid slug id/);
  }
});

test("rejects leftover numbered rules inside the section", (t) => {
  const { status, stderr } = fixture(t, { rules: "2. **Old rule.**" });
  assert.equal(status, 1);
  assert.match(stderr, /numbered rule must use a slug heading/);
});

test("matches by slug regardless of order or former number", (t) => {
  const { status, stderr } = fixture(t, {
    rules: "### `other-rule`: Other rule.",
    entries: [
      { id: "other-rule", title: "Other rule.", formerlyRule: 1, process: true, reason: "Manual", files: {}, tests: {} },
      { ...fixEntry, formerlyRule: 2 },
    ],
  });
  assert.equal(status, 0, stderr);
});

const absentEntry = (absentFiles) => [{
  id: "keep-fix",
  title,
  files: {},
  tests: { "fix.test.ts": ["keeps the fix"] },
  absentFiles,
}];

test("passes when every absentFiles path is missing", (t) => {
  const { status, stdout, stderr } = fixture(t, { entries: absentEntry([".github/dependabot.yml"]) });
  assert.deepEqual({ status, stdout, stderr }, {
    status: 0, stdout: `FORK-WINS OK keep-fix "${title}"\n`, stderr: "",
  });
});

test("fails with the rule name if an absentFiles path exists", (t) => {
  const { status, stderr } = fixture(t, {
    entries: absentEntry([".github/dependabot.yml"]),
    extraFiles: { ".github/dependabot.yml": "version: 2\n" },
  });
  assert.equal(status, 1);
  assert.match(stderr, /FORK-WINS FAIL keep-fix "Keep the fork fix\.": file must not exist \(\.github\/dependabot\.yml\)/);
});

test("fails if absentFiles is not an array of nonempty paths", (t) => {
  for (const absentFiles of ["", [], [""], [1], ".github/dependabot.yml"]) {
    const { status, stderr } = fixture(t, { entries: absentEntry(absentFiles) });
    assert.equal(status, 1, JSON.stringify(absentFiles));
    assert.match(stderr, /FORK-WINS FAIL keep-fix "Keep the fork fix\.": expected absentFiles to be a nonempty array of paths/);
  }
});

test("rejects an indented slug heading without a manifest entry", (t) => {
  const { status, stderr } = fixture(t, { rules: "  ### `another-rule`: One more rule." });
  assert.equal(status, 1);
  assert.match(stderr, /missing or malformed slug heading/);
});
