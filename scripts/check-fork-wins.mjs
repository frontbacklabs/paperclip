import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const agentsPath = "AGENTS.md";
const manifestPath = "fork-wins.manifest.json";
const sectionHeading = "## Fork-wins rules (upstream sync guardrails)";
let failed = false;

function fail({ rule, title }, problem, file) {
  console.error(`FORK-WINS FAIL rule ${rule} "${title}": ${problem} (${file})`);
  failed = true;
}

function read(file, entry) {
  try {
    return readFileSync(resolve(file), "utf8");
  } catch (error) {
    fail(entry, `cannot read required file: ${error.code}`, file);
    return null;
  }
}

function parseRules(agents) {
  const lines = agents.split(/\r?\n/);
  const start = lines.indexOf(sectionHeading);
  if (start === -1) return [];

  const rules = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,2}\s/.test(line)) break;
    const numbered = /^(\d+)\.\s+(.*)$/.exec(line);
    if (numbered) {
      const title = /^\*\*(.+?)\*\*\s*$/.exec(numbered[2])?.[1];
      const rule = Number(numbered[1]);
      if (!title) {
        fail({ rule, title: numbered[2] }, "expected a bold rule title", agentsPath);
        continue;
      }
      rules.push({ rule, title, body: "" });
    } else if (rules.length > 0) {
      rules.at(-1).body += `\n${line}`;
    }
  }
  return rules;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function maskSource(source, preserveStrings = false) {
  return source.replace(/("(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (match, quoted) => preserveStrings && quoted ? quoted : match.replace(/[^\r\n]/g, " "));
}

function closingParen(source, open) {
  let depth = 1;
  for (let index = open + 1; index < source.length; index += 1) {
    if (source[index] === "(") depth += 1;
    if (source[index] === ")" && --depth === 0) return index;
  }
  return -1;
}

function functionScope(source, name) {
  const id = escapeRegExp(name);
  const masked = maskSource(source);
  const declaration = new RegExp(
    `^([ \\t]*)(?:export )?(?:(?:async )?function ${id}\\b|(?:const |let |var )?${id}\\s*=|(?:async )?${id}(?=\\s*\\())`, "m",
  ).exec(masked);
  if (!declaration) return null;
  let start = declaration.index + declaration[0].length;
  const parameters = /^\s*(?:async\s*)?(?:<[^>\n]+>\s*)?\(/.exec(masked.slice(start));
  if (parameters) {
    const end = closingParen(masked, start + parameters[0].length - 1);
    if (end === -1) return null;
    start = end + 1;
  }
  const rest = masked.slice(start);
  const next = new RegExp(`^${declaration[1]}(?:}|(?:export )?(?:(?:async )?function |const |let |var |class |(?:async )?\\w+\\())`, "m").exec(rest);
  return source.slice(start, start + (next?.index ?? rest.length));
}

function testTitles(source) {
  const withoutComments = maskSource(source, true);
  const masked = maskSource(source);
  const disabledSuites = [];
  for (const suite of masked.matchAll(/(?<![\w$.])(?:describe|suite)(?:\.(?:concurrent|sequential))*\.(?:skip|todo)(\.each)?\s*\(/g)) {
    let end = closingParen(masked, suite.index + suite[0].length - 1);
    if (end !== -1 && suite[1]) {
      const callbackCall = /^\s*\(/.exec(masked.slice(end + 1));
      end = callbackCall ? closingParen(masked, end + callbackCall[0].length) : -1;
    }
    if (end !== -1) disabledSuites.push([suite.index, end]);
  }
  const titles = new Set();
  const calls = withoutComments.matchAll(/^[ \t]*(?:it|test)(?:\.(?:only|concurrent|fails))*(?:\.each\([\s\S]*?\)\s*)?\(\s*(["'`])((?:\\[\s\S]|(?!\1)[^\\])*)\1\s*(?=[,)])/gm);
  for (const call of calls) {
    const start = call.index + call[0].search(/\S/);
    if (masked[start] === " " || disabledSuites.some(([from, to]) => start > from && start < to)) continue;
    titles.add(call[2]);
  }
  return titles;
}

function checkArtifacts(rule, entry) {
  const { files, tests, absentFiles = [] } = entry;
  if (!files || typeof files !== "object" || Array.isArray(files) ||
      !tests || typeof tests !== "object" || Array.isArray(tests)) {
    fail(rule, "expected files and tests objects", manifestPath);
    return;
  }
  if (Object.hasOwn(entry, "absentFiles") && (!Array.isArray(absentFiles) || absentFiles.length === 0 ||
      absentFiles.some((file) => typeof file !== "string" || !file))) {
    fail(rule, "expected absentFiles to be a nonempty array of paths", manifestPath);
    return;
  }
  if (entry.process === true ? !entry.reason?.trim?.() : Object.keys(files).length + absentFiles.length === 0) {
    fail(rule, "expected a guarded file or a process rule with a reason", manifestPath);
  }
  for (const file of absentFiles) {
    if (existsSync(resolve(file))) fail(rule, "file must not exist", file);
  }
  for (const file of new Set(rule.body.match(/[\w./-]+\.(?:test|spec)\.[cm]?[jt]sx?/g))) {
    if (!Object.hasOwn(tests, file)) fail(rule, "documented regression test file is not listed in manifest", file);
  }
  for (const [file, literals] of Object.entries(files)) {
    const source = read(file, rule);
    if (source === null) continue;
    if (!Array.isArray(literals)) {
      fail(rule, "expected an array of required literals", file);
      continue;
    }
    for (const literal of literals) {
      const { text, scope } = typeof literal === "string" ? { text: literal } : (literal ?? {});
      if (typeof text !== "string" || !text || (scope !== undefined && (typeof scope !== "string" || !scope))) {
        fail(rule, "expected a nonempty literal or { text, scope }", file);
        continue;
      }
      const target = scope ? functionScope(source, scope) : source;
      if (!target?.includes(text)) {
        fail(rule, `missing literal ${JSON.stringify(text)}${scope ? ` in ${scope}` : ""}`, file);
      }
    }
  }
  for (const [file, names] of Object.entries(tests)) {
    const source = read(file, rule);
    if (source === null) continue;
    if (!Array.isArray(names) || names.length === 0) {
      fail(rule, "expected a nonempty array of test titles", file);
      continue;
    }
    const titles = testTitles(source);
    for (const name of names) {
      if (!titles.has(name)) fail(rule, `missing test title ${JSON.stringify(name)}`, file);
    }
  }
}

function check() {
  const input = { rule: 0, title: "Fork-wins guard inputs" };
  const agents = read(agentsPath, input);
  const manifest = read(manifestPath, input);
  if (agents === null || manifest === null) return;
  const rules = parseRules(agents);
  if (!rules.length) fail(input, "no numbered rules in the fork-wins section", agentsPath);
  let entries;
  try {
    entries = JSON.parse(manifest);
    if (!Array.isArray(entries)) throw new Error("expected an array of entries");
  } catch (error) {
    fail(input, `invalid manifest: ${error.message}`, manifestPath);
    return;
  }

  const byRule = new Map();
  for (const entry of entries) {
    if (!Number.isSafeInteger(entry?.rule) || entry.rule < 1 ||
        typeof entry.title !== "string" || !entry.title) {
      fail(input, "manifest entry must have a positive rule number and nonempty title", manifestPath);
      continue;
    }
    if (byRule.has(entry.rule)) fail(entry, "duplicate manifest rule number", manifestPath);
    byRule.set(entry.rule, entry);
    if (!rules.some(({ rule, title }) => rule === entry.rule && title === entry.title)) {
      fail(entry, "manifest entry has no matching rule number and title", agentsPath);
    }
  }
  const seen = new Set();
  for (const rule of rules) {
    if (seen.has(rule.rule)) fail(rule, "duplicate rule number", agentsPath);
    seen.add(rule.rule);
    const entry = byRule.get(rule.rule);
    if (entry?.title !== rule.title) {
      fail(rule, "missing manifest entry with matching rule number and title", manifestPath);
    } else {
      checkArtifacts(rule, entry);
    }
  }
  if (!failed) {
    for (const { rule, title } of rules) console.log(`FORK-WINS OK rule ${rule} "${title}"`);
  }
}

check();
if (failed) process.exitCode = 1;
