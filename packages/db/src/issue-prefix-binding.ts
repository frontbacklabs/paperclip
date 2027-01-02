import { eq, sql } from "drizzle-orm";
import type { Db } from "./client.js";
import { companies } from "./schema/companies.js";

type Binding = { companyId: string; prefixes: [string, string] };

/** Exactly one operator binding. A bad setting must never silently release reservations. */
export function issuePrefixBinding(): Binding | null {
  const value = process.env.PAPERCLIP_ISSUE_PREFIX_ALIASES;
  if (value === undefined || value === "") return null;
  const match = /^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}):([A-Z]{3}):([A-Z]{3})$/.exec(value);
  if (!match || match[2] === match[3]) throw new Error("Invalid PAPERCLIP_ISSUE_PREFIX_ALIASES");
  return { companyId: match[1]!, prefixes: [match[2]!, match[3]!] };
}

export function reservedIssuePrefix(prefix: string) {
  return issuePrefixBinding()?.prefixes.includes(prefix.toUpperCase()) ?? false;
}

export function ownerPrefix({ companyId, prefixes: [first, second] }: Binding) {
  return sql`(select owner.issue_prefix from companies owner
    where owner.id = ${companyId} and owner.issue_prefix in (${first}, ${second})
      and not exists (select 1 from companies rival where rival.id <> owner.id
        and upper(rival.issue_prefix) in (${first}, ${second})))`;
}

export function companyPrefixCondition(prefix: string) {
  const binding = issuePrefixBinding();
  if (!binding) return eq(companies.issuePrefix, prefix);
  if (!binding.prefixes.includes(prefix)) {
    return sql`(${companies.issuePrefix} = ${prefix} and ${companies.id} <> ${binding.companyId})`;
  }
  return sql`(${companies.id} = ${binding.companyId} and ${companies.issuePrefix} = ${ownerPrefix(binding)})`;
}

/** Run after acquiring the company row, before writing a reserved range. */
export async function validIssueAllocation(
  tx: Pick<Db, "select">, companyId: string, prefix: string, first: number, last = first,
) {
  const binding = issuePrefixBinding();
  if (!binding) return true;
  if (companyId.toLowerCase() !== binding.companyId) {
    return !reservedIssuePrefix(prefix);
  }
  const [a, b] = binding.prefixes;
  const [owner] = await tx.select({ id: companies.id }).from(companies)
    .where(sql`${companies.id} = ${binding.companyId} and ${ownerPrefix(binding)} = ${prefix}
      and not exists (select 1 from issues i where i.company_id = ${binding.companyId}
        and i.issue_number between ${first} and ${last})
      and not exists (select 1 from generate_series(${first}::int, ${last}::int) n join issues i
        on i.identifier ilike ${a} || '-' || n::text or i.identifier ilike ${b} || '-' || n::text)`);
  return Boolean(owner);
}
