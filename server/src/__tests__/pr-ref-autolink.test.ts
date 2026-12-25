import { describe, expect, it, vi } from "vitest";
import * as chat from "chat";

vi.mock("chat", async importOriginal => {
  const original = await importOriginal<typeof import("chat")>();
  return {
    ...original,
    parseMarkdown: vi.fn(original.parseMarkdown),
  };
});

import {
  autolinkPrRefs,
  autolinkPrRefsForAgent,
  autolinkPrRefsWithinLimit,
  hasAgentOnlyAuthorship,
  sliceUtf16WholeCharacters,
} from "../services/pr-ref-autolink.js";

function linked(visible: string, repo: string, number: number | string) {
  return `[${visible}](https://github.com/frontbacklabs/${repo}/pull/${number})`;
}

describe("autolinkPrRefs", () => {
  it("rewrites a plain bare ref", () => {
    expect(autolinkPrRefs("See ren-backend#267 for details")).toBe(
      `See ${linked("ren-backend#267", "ren-backend", 267)} for details`,
    );
  });

  it("rewrites multiple refs in one text", () => {
    expect(autolinkPrRefs("ren-web#7 and paperclip#24")).toBe(
      `${linked("ren-web#7", "ren-web", 7)} and ${linked("paperclip#24", "paperclip", 24)}`,
    );
  });

  it("preserves a frontbacklabs prefix in the visible text without duplicating it in the URL", () => {
    expect(autolinkPrRefs("frontbacklabs/ren-swift#12")).toBe(
      linked("frontbacklabs/ren-swift#12", "ren-swift", 12),
    );
  });

  it("matches repos case-insensitively and lowercases only the URL repo", () => {
    expect(autolinkPrRefs("ReN-Web#7 and FrontBackLabs/Paperclip#24")).toBe(
      `${linked("ReN-Web#7", "ren-web", 7)} and ${linked("FrontBackLabs/Paperclip#24", "paperclip", 24)}`,
    );
  });

  it.each([
    ["paperclip#24", "paperclip", 24],
    ["open-wearables#3", "open-wearables", 3],
    ["open_wearables#3", "open_wearables", 3],
    ["ren-design-system#12", "ren-design-system", 12],
    ["ren-bbb#5", "ren-bbb", 5],
  ])("rewrites %s", (visible, repo, number) => {
    expect(autolinkPrRefs(`see ${visible}`)).toBe(`see ${linked(visible, repo, number)}`);
  });

  it.each([".", ",", ")", ":"])("keeps trailing punctuation %s outside the link", (punctuation) => {
    const input = `see ren-web#7${punctuation}`;
    expect(autolinkPrRefs(input)).toBe(
      `see ${linked("ren-web#7", "ren-web", 7)}${punctuation}`,
    );
  });

  it("rewrites refs at the start and end of text and lines", () => {
    expect(autolinkPrRefs("ren-web#7")).toBe(linked("ren-web#7", "ren-web", 7));
    expect(autolinkPrRefs("first line\nren-web#7")).toBe(
      `first line\n${linked("ren-web#7", "ren-web", 7)}`,
    );
    expect(autolinkPrRefs("ren-web#7\nlast line")).toBe(
      `${linked("ren-web#7", "ren-web", 7)}\nlast line`,
    );
  });

  it("leaves refs already inside markdown link text or target untouched", () => {
    expect(autolinkPrRefs("[ren-web#7](https://github.com/frontbacklabs/ren-web/pull/7)")).toBe(
      "[ren-web#7](https://github.com/frontbacklabs/ren-web/pull/7)",
    );
    expect(autolinkPrRefs("[see ren-web#7](https://example.com/docs)")).toBe(
      "[see ren-web#7](https://example.com/docs)",
    );
    expect(autolinkPrRefs("[x](https://example.com/a/ren-web#7)")).toBe(
      "[x](https://example.com/a/ren-web#7)",
    );
    expect(autolinkPrRefs("[see ren-web#7](https://example.com/it's)")).toBe(
      "[see ren-web#7](https://example.com/it's)",
    );
    expect(autolinkPrRefs("[see `]` ren-web#7](https://example.com/docs)")).toBe(
      "[see `]` ren-web#7](https://example.com/docs)",
    );
  });

  it("rewrites a ref after a compact label colon", () => {
    expect(autolinkPrRefs("PR:ren-web#7")).toBe(
      `PR:${linked("ren-web#7", "ren-web", 7)}`,
    );
  });

  it("leaves refs inside bare URLs and autolinks untouched", () => {
    expect(autolinkPrRefs("https://example.com/a/ren-web#7")).toBe(
      "https://example.com/a/ren-web#7",
    );
    expect(autolinkPrRefs("https://example.com/a?x=ren-web#7")).toBe(
      "https://example.com/a?x=ren-web#7",
    );
    expect(autolinkPrRefs("ftp://example.com/a?x=ren-web#7")).toBe(
      "ftp://example.com/a?x=ren-web#7",
    );
    expect(autolinkPrRefs("data:text/plain,ren-web#7")).toBe(
      "data:text/plain,ren-web#7",
    );
    expect(autolinkPrRefs("mailto:person@example.com?subject=ren-web#7")).toBe(
      "mailto:person@example.com?subject=ren-web#7",
    );
    expect(autolinkPrRefs("file:C:\\tmp\\ren-web#7")).toBe(
      "file:C:\\tmp\\ren-web#7",
    );
    expect(autolinkPrRefs("file:///C:\\tmp\\ren-web#7")).toBe(
      "file:///C:\\tmp\\ren-web#7",
    );
    expect(autolinkPrRefs("<https://example.com/a/ren-web#7>")).toBe(
      "<https://example.com/a/ren-web#7>",
    );
  });

  it("rewrites refs in cells after slashless URLs in compact tables", () => {
    const table = "|Contact|Ref|\n|---|---|\n|mailto:person@example.com|ren-web#7|";
    expect(autolinkPrRefs(table)).toBe(
      `|Contact|Ref|\n|---|---|\n|mailto:person@example.com|${linked("ren-web#7", "ren-web", 7)}|`,
    );
  });

  it("leaves refs inside reference link text, labels, and targets untouched", () => {
    expect(autolinkPrRefs("[ren-web#7]: https://example.com/ren-web#8\n\n[ren-web#7]")).toBe(
      "[ren-web#7]: https://example.com/ren-web#8\n\n[ren-web#7]",
    );
  });

  it("leaves refs inside inline code spans untouched", () => {
    expect(autolinkPrRefs("use `ren-web#7` here")).toBe("use `ren-web#7` here");
    expect(autolinkPrRefs("😀 `ren-web#7` ren-web#8")).toBe(
      `😀 \`ren-web#7\` ${linked("ren-web#8", "ren-web", 8)}`,
    );
    expect(autolinkPrRefs("use ``ren-web#7`` here")).toBe("use ``ren-web#7`` here");
    expect(autolinkPrRefs("use `` `ren-web#7` `` here")).toBe("use `` `ren-web#7` `` here");
    expect(autolinkPrRefs("use `ren-web#7\\` here")).toBe("use `ren-web#7\\` here");
    expect(autolinkPrRefs("use \\`ren-web#7\\` here")).toBe(
      "use \\`" + linked("ren-web#7", "ren-web", 7) + "\\` here",
    );
  });

  it("leaves refs inside fenced code blocks untouched", () => {
    const backtickFence = "```ts\nren-web#7\n```\nren-web#8";
    expect(autolinkPrRefs(backtickFence)).toBe(
      `\`\`\`ts\nren-web#7\n\`\`\`\n${linked("ren-web#8", "ren-web", 8)}`,
    );

    const tildeFence = "~~~json\nren-web#7\n~~~\nren-web#8";
    expect(autolinkPrRefs(tildeFence)).toBe(
      `~~~json\nren-web#7\n~~~\n${linked("ren-web#8", "ren-web", 8)}`,
    );
  });

  it("treats an unclosed fence as code through end of text", () => {
    expect(autolinkPrRefs("```\nren-web#7\npaperclip#24")).toBe(
      "```\nren-web#7\npaperclip#24",
    );
  });

  it("leaves PR #12, unrelated #12, issue#5, and ren#5 untouched", () => {
    expect(autolinkPrRefs("PR #12 and #12 and issue#5 and ren#5")).toBe(
      "PR #12 and #12 and issue#5 and ren#5",
    );
  });

  it("leaves refs preceded by a slash, bracket, or word character untouched", () => {
    expect(autolinkPrRefs("foo/ren-web#7 xren-web#8 [ren-web#9")).toBe(
      "foo/ren-web#7 xren-web#8 [ren-web#9",
    );
  });

  describe("pasted pull request URLs", () => {
    const url = "https://github.com/frontbacklabs/ren-web/pull/7";
    const link = linked("ren-web#7", "ren-web", 7);

    it("rewrites a bare pull request URL to a short link", () => {
      expect(autolinkPrRefs(`See ${url} for details`)).toBe(`See ${link} for details`);
      expect(autolinkPrRefs(url)).toBe(link);
      expect(autolinkPrRefs(`😀 ${url}\n\n- ${url}\n\n| PR |\n|---|\n| ${url} |`)).toBe(
        `😀 ${link}\n\n- ${link}\n\n| PR |\n|---|\n| ${link} |`,
      );
      expect(autolinkPrRefs("https://github.com/frontbacklabs/open_wearables_ios_sdk/pull/12")).toBe(
        linked("open_wearables_ios_sdk#12", "open_wearables_ios_sdk", 12),
      );
    });

    it("keeps the pasted URL as the link target", () => {
      const mixedCase = "https://github.com/FrontBackLabs/Ren-Web/pull/7";
      expect(autolinkPrRefs(mixedCase)).toBe(`[Ren-Web#7](${mixedCase})`);
    });

    it("rewrites a pasted URL inside bracketed prose", () => {
      expect(autolinkPrRefs(`See [the PR at ${url} for details].`)).toBe(
        `See [the PR at ${link} for details].`,
      );
      expect(autolinkPrRefs(`[${url}]`)).toBe(`[${link}]`);
    });

    it("rewrites a pasted URL directly after a markdown link or code span", () => {
      expect(autolinkPrRefs(`[build logs](https://example.com),${url}`)).toBe(
        `[build logs](https://example.com),${link}`,
      );
      expect(autolinkPrRefs(`<https://example.com>,${url}`)).toBe(`<https://example.com>,${link}`);
      expect(autolinkPrRefs(`\`npm test\`,${url}`)).toBe(`\`npm test\`,${link}`);
    });

    it("rewrites pasted URLs and short refs in the same text", () => {
      expect(autolinkPrRefs(`${url} and paperclip#24, then ${url}`)).toBe(
        `${link} and ${linked("paperclip#24", "paperclip", 24)}, then ${link}`,
      );
    });

    it.each([".", ",", ")", ":", ";", "!", "?", "\"", "'", "**", ").", "—merged", "’s", "…", "。", "）", "、次へ"])(
      "keeps trailing punctuation %s outside the pasted URL link",
      (punctuation) => {
        expect(autolinkPrRefs(`see ${url}${punctuation}`)).toBe(`see ${link}${punctuation}`);
      },
    );

    it.each([
      ["a markdown link target", `[the change](${url})`],
      ["markdown link text", `[${url}](${url})`],
      ["a titled link", `[x](${url} "title")`],
      ["an autolink", `<${url}>`],
      ["a Slack link", `<${url}|ren-web#7>`],
      ["an image", `![x](${url})`],
      ["a reference definition", `[x]: ${url}\n\n[x]`],
      ["an HTML attribute", `<a href="${url}">x</a>`],
      ["inline code", `use \`${url}\` here`],
      ["a backtick fence", `\`\`\`\n${url}\n\`\`\``],
      ["an unclosed fence", `~~~\n${url}`],
      ["indented code", `text\n\n    ${url}`],
    ])("leaves a pull request URL in %s untouched", (_name, input) => {
      expect(autolinkPrRefs(input)).toBe(input);
    });

    it.each([
      "https://github.com/other/ren-web/pull/7",
      "https://github.com/frontbacklabs-fork/ren-web/pull/7",
      `${url}/`,
      `${url}/files`,
      `${url}#discussion_r123`,
      `${url}#issuecomment-123`,
      `${url}?w=1`,
      `${url}abc`,
      `${url}-x`,
      `${url}—https://github.com/frontbacklabs/ren-web/pull/8`,
      `${url},https://github.com/frontbacklabs/ren-web/pull/8`,
      "https://github.com/frontbacklabs/ren-web/issues/7",
      "http://github.com/frontbacklabs/ren-web/pull/7",
      `https://example.com/?next=${url}`,
      `mailto:dev@example.com?body=${url}`,
      `ftp://example.com/?next=${url}`,
      `slack://open?url=${url}`,
      `${url}.diff`,
      `${url}\`code\``,
    ])("leaves %s untouched", (input) => {
      expect(autolinkPrRefs(`see ${input} here`)).toBe(`see ${input} here`);
    });

    it.each(["\\", "!", "\\[x]("])("does not create a link directly after %s", (prefix) => {
      expect(autolinkPrRefs(`${prefix}${url} x`)).toBe(`${prefix}${url} x`);
    });

    it("rewrites agent text only and respects the length limit", () => {
      expect(autolinkPrRefsForAgent(url, "agent-1", null)).toBe(link);
      expect(autolinkPrRefsForAgent(url, "agent-1", "user-1")).toBe(url);
      expect(autolinkPrRefsForAgent(url, null, "user-1")).toBe(url);
      expect(autolinkPrRefsForAgent(url, "agent-1", null, link.length - 1)).toBe(url);
      expect(autolinkPrRefsWithinLimit(url, link.length)).toBe(link);
    });
  });

  it("returns the original text when markdown parsing throws", () => {
    vi.mocked(chat.parseMarkdown).mockImplementationOnce(() => {
      throw new Error("parser failed");
    });
    const input = "See ren-web#7.";
    expect(autolinkPrRefs(input)).toBe(input);
  });

  it("is idempotent", () => {
    const input = [
      "See ren-backend#267 and frontbacklabs/ren-swift#12.",
      "",
      "```ts",
      "ren-web#7",
      "```",
      "",
      "`paperclip#24` and open_wearables#3",
    ].join("\n");
    const once = autolinkPrRefs(input);
    expect(autolinkPrRefs(once)).toBe(once);
  });

  it("does not let one rewritten ref create a new boundary for an adjacent ref", () => {
    const input = "ren-web#7paperclip#24";
    expect(autolinkPrRefs(input)).toBe(input);
    expect(autolinkPrRefs(autolinkPrRefs(input))).toBe(autolinkPrRefs(input));
  });

  it("does not shorten a multi-digit number before an adjacent ref", () => {
    const inputs = [
      "ren-web#24paperclip#12",
      "paperclip#24frontbacklabs/ren-swift#12",
    ];
    for (const input of inputs) {
      expect(autolinkPrRefs(input)).toBe(input);
      expect(autolinkPrRefs(autolinkPrRefs(input))).toBe(autolinkPrRefs(input));
    }
  });

  it("keeps seeded mixed markdown and reference inputs idempotent", () => {
    const tokens = [
      "ren-web#7",
      "paperclip#24",
      "frontbacklabs/ren-swift#12",
      "`",
      "```",
      "~~~",
      "[",
      "]",
      "(",
      ")",
      "https://example.com/a#b",
      "<https://example.com/a#b>",
      "https://github.com/frontbacklabs/ren-web/pull/7",
      "https://github.com/frontbacklabs/paperclip/pull/24/files",
      "—",
      "!",
      "|",
      " ",
      "\n",
      "x",
      "/",
      ".",
      ",",
      "😀",
      "\\",
      "'",
      "*",
      "foo/ren-web#7",
    ];
    let seed = 123456789;
    const random = () => {
      seed = (seed * 1103515245 + 12345) >>> 0;
      return seed / 0x100000000;
    };
    for (let index = 0; index < 1_000; index += 1) {
      const count = 1 + Math.floor(random() * 18);
      let input = "";
      for (let tokenIndex = 0; tokenIndex < count; tokenIndex += 1) {
        input += tokens[Math.floor(random() * tokens.length)];
      }
      const once = autolinkPrRefs(input);
      expect(autolinkPrRefs(once)).toBe(once);
    }
  });

  it("falls back to the original text when the rewritten text would exceed the field limit", () => {
    const original = "ren-web#7";
    const rewritten = autolinkPrRefs(original);
    expect(rewritten).not.toBe(original);
    expect(autolinkPrRefsWithinLimit(original, original.length)).toBe(original);
    expect(autolinkPrRefsWithinLimit(original, rewritten.length)).toBe(rewritten);
  });

  it("measures ordinary Zod max lengths in Unicode code points and opt-in limits in UTF-16 length", () => {
    const original = `${"😀".repeat(19_900)} ren-web#7`;
    const rewritten = autolinkPrRefs(original);
    expect(autolinkPrRefsWithinLimit(original, 20_000)).toBe(rewritten);
    expect(autolinkPrRefsWithinLimit(original, 20_000, "utf16")).toBe(original);
  });
});

describe("sliceUtf16WholeCharacters", () => {
  it("does not split a surrogate pair at the UTF-16 cutoff", () => {
    const text = `${"x".repeat(3_999)}😀`;
    expect(sliceUtf16WholeCharacters(text, 4_000)).toBe("x".repeat(3_999));
    expect(sliceUtf16WholeCharacters(text, 4_001)).toBe(text);
  });
});

describe("agent authorship helpers", () => {
  it("detects agent-only authors and rejects human, hybrid, and system authors", () => {
    expect(hasAgentOnlyAuthorship("agent-1", null)).toBe(true);
    expect(hasAgentOnlyAuthorship("agent-1")).toBe(true);
    expect(hasAgentOnlyAuthorship("agent-1", "user-1")).toBe(false);
    expect(hasAgentOnlyAuthorship(null, null)).toBe(false);
    expect(hasAgentOnlyAuthorship(null, "user-1")).toBe(false);
  });

  it("rewrites agent text and leaves human or system text verbatim", () => {
    const input = "see ren-web#7";
    const rewritten = autolinkPrRefs(input);
    expect(autolinkPrRefsForAgent(input, "agent-1", null)).toBe(rewritten);
    expect(autolinkPrRefsForAgent(input, "agent-1", "user-1")).toBe(input);
    expect(autolinkPrRefsForAgent(input, null, null)).toBe(input);
  });

  it("applies max-length fallback for agent text", () => {
    const input = "ren-web#7";
    expect(autolinkPrRefsForAgent(input, "agent-1", null, input.length)).toBe(input);
    expect(autolinkPrRefsForAgent(input, "agent-1", null, autolinkPrRefs(input).length)).toBe(
      autolinkPrRefs(input),
    );
  });
});
