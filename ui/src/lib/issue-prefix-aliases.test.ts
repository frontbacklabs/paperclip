import { describe, expect, it } from "vitest";
import { canonicalCompanyPath, companyForPrefix } from "./issue-prefix-aliases";

describe("company route aliases", () => {
  it("canonicalizes mixed routes once in either direction", () => {
    const prefixes = ["AAA", "BBB"];
    for (const issuePrefix of prefixes) {
      const owner = { issuePrefix, issuePrefixAliases: prefixes };
      expect(companyForPrefix([owner], "bbb")).toBe(owner);
      for (const path of ["/AAA/issues/bbb-3", "/BBB/issues/AAA-3"]) {
        const canonical = canonicalCompanyPath(owner, path);
        expect(canonical).toBe(`/${issuePrefix}/issues/${issuePrefix}-3`);
        expect(canonicalCompanyPath(owner, canonical)).toBe(canonical);
      }
      for (const suffix of ["/issues/AAA-03", "/projects/BBB-1", "/issues/11111111-1111-4111-8111-111111111111"]) {
        expect(canonicalCompanyPath(owner, "/BBB" + suffix)).toBe("/" + issuePrefix + suffix);
      }
    }
  });

  it("rejects ambiguous or invalid company metadata", () => {
    const owner = { issuePrefix: "AAA", issuePrefixAliases: ["AAA", "BBB"] };
    expect(companyForPrefix([owner, { issuePrefix: "BBB" }], "BBB")).toBeUndefined();
    expect(companyForPrefix([{ ...owner, issuePrefixAliases: [] }], "AAA")).toBeUndefined();
    expect(companyForPrefix([{ issuePrefix: "AAA" }], "BBB")).toBeUndefined();
  });
});
