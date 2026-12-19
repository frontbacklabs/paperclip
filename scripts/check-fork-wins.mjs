import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const agentsPath = "AGENTS.md";
const manifestPath = "fork-wins.manifest.json";
const sectionHeading = "## Fork-wins rules (upstream sync guardrails)";
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const input = { title: "Fork-wins guard inputs" };
let failed = false;

function fail({ id, title }, problem, file) {
  const prefix = id ? `FORK-WINS FAIL ${id}` : "FORK-WINS FAIL rule-inputs";
  console.error(`${prefix} "${title}": ${problem} (${file})`);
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
    if (/^#{1,2}(?:\s|$)/.test(line)) break;
    if (/^\d+\.\s+\*\*/.test(line)) {
      fail(input, `numbered rule must use a slug heading: ${line}`, agentsPath);
    } else if (/^ {0,3}###(?:\s|$)/.test(line)) {
      const heading = /^### `([^`]*)`: (\S.*)$/.exec(line.trimEnd());
      if (!heading || !slugPattern.test(heading[1])) {
        fail(input, `missing or malformed slug heading: ${line}`, agentsPath);
        continue;
      }
      const [, id, title] = heading;
      rules.push({ id, title, body: "" });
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
  const agents = read(agentsPath, input);
  const manifest = read(manifestPath, input);
  if (agents === null || manifest === null) return;
  const rules = parseRules(agents);
  if (!rules.length) fail(input, "no slug headings in the fork-wins section", agentsPath);
  let entries;
  try {
    entries = JSON.parse(manifest);
    if (!Array.isArray(entries)) throw new Error("expected an array of entries");
  } catch (error) {
    fail(input, `invalid manifest: ${error.message}`, manifestPath);
    return;
  }

  const byId = new Map();
  for (const entry of entries) {
    if (typeof entry?.id !== "string" || !slugPattern.test(entry.id) ||
        typeof entry.title !== "string" || !entry.title.trim()) {
      fail(input, "manifest entry must have a valid slug id and nonempty title", manifestPath);
      continue;
    }
    if (byId.has(entry.id)) fail(entry, "duplicate manifest id", manifestPath);
    byId.set(entry.id, entry);
  }

  const seen = new Set();
  for (const rule of rules) {
    if (seen.has(rule.id)) fail(rule, "duplicate rule slug", agentsPath);
    seen.add(rule.id);
    const entry = byId.get(rule.id);
    if (!entry) {
      fail(rule, "missing manifest entry", manifestPath);
    } else if (entry.title !== rule.title) {
      fail(rule, `manifest title mismatch: "${entry.title}"`, manifestPath);
    } else {
      checkArtifacts(rule, entry);
    }
  }
  for (const entry of byId.values()) {
    if (!seen.has(entry.id)) fail(entry, "manifest entry has no matching rule", agentsPath);
  }
  if (!failed) {
    for (const { id, title } of rules) console.log(`FORK-WINS OK ${id} "${title}"`);
  }
}

check();
if (failed) process.exitCode = 1;
