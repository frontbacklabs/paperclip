import type { Company } from "@paperclipai/shared";

type PrefixOwner = Pick<Company, "issuePrefix" | "issuePrefixAliases">;

export function companyPrefixes(company: PrefixOwner): string[] {
  const aliases = company.issuePrefixAliases;
  if (!aliases) return [company.issuePrefix];
  if (aliases.length !== 2 || aliases[0] === aliases[1] || !aliases.includes(company.issuePrefix)
      || !aliases.every(prefix => /^[A-Z]{3}$/.test(prefix))) return [];
  return aliases;
}

export function companyForPrefix<T extends PrefixOwner>(companies: T[], prefix?: string) {
  if (!prefix) return undefined;
  const requested = prefix.toUpperCase();
  let match: T | undefined;
  for (const company of companies) {
    if (!companyPrefixes(company).some(key => key.toUpperCase() === requested)) continue;
    if (match) return undefined;
    match = company;
  }
  return match;
}

export function canonicalIssueKey(company: PrefixOwner | null | undefined, key: string) {
  const match = /^([A-Za-z]{3})-([1-9][0-9]{0,9})$/.exec(key);
  if (!match || !company?.issuePrefixAliases || Number(match[2]) > 2147483647) return key;
  return companyPrefixes(company).includes(match[1]!.toUpperCase())
    ? `${company.issuePrefix}-${match[2]}`
    : key;
}

export function canonicalCompanyPath(company: PrefixOwner, pathname: string) {
  const segments = pathname.split("/");
  segments[1] = company.issuePrefix;
  if (segments[2] === "issues" && segments[3]) {
    segments[3] = canonicalIssueKey(company, segments[3]);
  }
  return segments.join("/");
}
