import { afterEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { boundSearchCondition, issueKeyCondition, issuePrefixBinding, reservedIssuePrefix, resolvedIssueKeys } from "./issue-prefix-aliases.js";
import { pickAvailableIssuePrefix } from "./issue-prefix.js";

const company = "11111111-1111-4111-8111-111111111111";
const setting = "PAPERCLIP_ISSUE_PREFIX_ALIASES";
const condition = (key: string) => new PgDialect().sqlToQuery(issueKeyCondition(key));

describe("issue prefix binding", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("leaves exact lookup alone without a binding", () => {
    vi.stubEnv(setting, undefined);
    expect(condition("bbb-1").params).toEqual(["BBB-1"]);
    expect(reservedIssuePrefix("AAA")).toBe(false);
  });

  it.each(["AAA:BBB", company + ":AAA:AAA", company + ":aaa:BBB", company + ":AAA:BBB:CCC",
    company + ":AAA:BBB," + company + ":CCC:DDD"])("rejects invalid settings %s", value => {
    vi.stubEnv(setting, value);
    expect(issuePrefixBinding).toThrow(/Invalid/);
  });

  it("reserves both spellings for one owner", async () => {
    vi.stubEnv(setting, company + ":AAA:BBB");
    const db = { select: () => ({ from: () => ({ where: async () => [] }) }) };
    for (const prefix of ["AAA", "BBB"]) {
      expect(reservedIssuePrefix(prefix.toLowerCase())).toBe(true);
      expect(await pickAvailableIssuePrefix(db as never, prefix)).toBe(prefix + "A");
      expect(resolvedIssueKeys(company, prefix + "-42")).toEqual(["AAA-42", "BBB-42"]);
    }
    expect(resolvedIssueKeys("22222222-2222-4222-8222-222222222222", "BBB-1")).toEqual(["BBB-1"]);
    expect(condition("aaa-42")).toEqual(condition("BBB-42"));
    for (const key of ["AAA-0", "AAA-01", "AAA--3", "BBB-2147483648", "BBB-1x"]) {
      expect(condition(key).sql).toBe("false");
      expect(new PgDialect().sqlToQuery(boundSearchCondition(key)!).sql).toBe("false");
    }
    expect(boundSearchCondition("LEG-aBc123")).toBeUndefined();
  });
});
