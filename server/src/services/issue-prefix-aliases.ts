import { companies, issues, type Db } from "@paperclipai/db";
import { eq, inArray, sql, type SQL } from "drizzle-orm";
import { unprocessable } from "../errors.js";

import { issuePrefixBinding, ownerPrefix, reservedIssuePrefix, validIssueAllocation } from "@paperclipai/db/issue-prefix-binding";

export { companyPrefixCondition, issuePrefixBinding, reservedIssuePrefix } from "@paperclipai/db/issue-prefix-binding";

/** Only the authorized company projection carries aliases. Empty means a conflicting binding. */
export function companyAliasProjection() {
  const binding = issuePrefixBinding();
  if (!binding) return { issuePrefixAliases: sql<string[] | null>`null::json` };
  const [first, second] = binding.prefixes;
  return {
    issuePrefixAliases: sql<string[] | null>`case
      when ${companies.id} = ${binding.companyId} and ${companies.issuePrefix} = ${ownerPrefix(binding)}
        then json_build_array(${first}::text, ${second}::text)
      when ${companies.id} = ${binding.companyId} or upper(${companies.issuePrefix}) in (${first}, ${second})
        then '[]'::json end`,
  };
}

function numberOf(key: string): number | null {
  const digits = key.split("-")[1];
  if (!digits || !/^[A-Z]{3}-[1-9][0-9]{0,9}$/.test(key) || Number(digits) > 2147483647) return null;
  return Number(digits);
}

export function isBoundKey(key: string) {
  return reservedIssuePrefix(key.split("-")[0]!.trim());
}

/** Only reserved keys are case-insensitive in exact legacy key lists and maps. */
export function normalizeBoundIssueKey(key: string) {
  return isBoundKey(key) ? key.toUpperCase() : key;
}

/** A caller's ordinary comparison must never see a reserved key, even in a mixed list. */
function matchIssueKeys(keys: string[], singleComparison?: SQL): SQL {
  const binding = issuePrefixBinding();
  if (!binding) return singleComparison ?? inArray(issues.identifier, keys);
  const ordinary: string[] = [];
  const numbers = new Set<number>();
  for (const key of keys) {
    if (!isBoundKey(key)) {
      ordinary.push(key);
      continue;
    }
    const number = numberOf(key.toUpperCase());
    if (number !== null) numbers.add(number);
  }
  const other = ordinary.length === 0 ? sql`false` : sql`(
    ${issues.companyId} <> ${binding.companyId} and
    ${singleComparison ?? inArray(issues.identifier, ordinary)}
  )`;
  if (!numbers.size) return other;
  const [first, second] = binding.prefixes;
  return sql`(${other} or (
    ${issues.companyId} = ${binding.companyId}
    and ${inArray(issues.issueNumber, [...numbers])}
    and ${issues.identifier} = ${ownerPrefix(binding)} || '-' || ${issues.issueNumber}::text
    and not exists (select 1 from issues duplicate
      where duplicate.company_id = ${binding.companyId} and duplicate.issue_number = ${issues.issueNumber}
        and duplicate.id <> ${issues.id})
    and not exists (select 1 from issues collision
      where collision.id <> ${issues.id} and (
        collision.identifier ilike ${first} || '-' || ${issues.issueNumber}::text
        or collision.identifier ilike ${second} || '-' || ${issues.issueNumber}::text))
  ))`;
}

export function issueKeysCondition(keys: string[]) {
  return matchIssueKeys(keys);
}

export function issueKeyCondition(key: string, ordinary = eq(issues.identifier, key.toUpperCase())) {
  return matchIssueKeys([key], ordinary);
}

/** Expand only rows already validated by issueKeysCondition. */
export function resolvedIssueKeys(companyId: string, identifier: string) {
  const binding = issuePrefixBinding();
  const number = numberOf(identifier);
  return binding?.companyId === companyId && number && isBoundKey(identifier)
    ? binding.prefixes.map(prefix => `${prefix}-${number}`)
    : [identifier];
}

/** Run after acquiring the company row, before writing a reserved range. */
export async function checkIssueAllocation(
  tx: Pick<Db, "select">, companyId: string, prefix: string, first: number, last = first,
) {
  if (!await validIssueAllocation(tx, companyId, prefix, first, last)) {
    throw unprocessable("Conflicting issue prefix ownership or identifier");
  }
}

export function boundSearchCondition(text: string) {
  const key = text.trim();
  if (!/^[A-Za-z]{3}-\S*$/.test(key) || !isBoundKey(key)) return undefined;
  return sql<boolean>`${issueKeyCondition(key)}`;
}
