import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { DEFAULT_RULES } from "../src/config.ts";
import { classify, parseRules } from "../src/rules/engine.ts";
import { lintPattern } from "../src/rules/lint.ts";

describe("lint", () => {
  test("rejects nested unbounded quantifiers, backreferences and lookbehind", () => {
    expect(lintPattern("(a+)+")).toBe("nested quantifier");
    expect(lintPattern("(?:\\w*\\s)*")).toBe("nested quantifier");
    expect(lintPattern("((ab)+c){2,}")).toBe("nested quantifier");
    expect(lintPattern("(a)\\1")).toContain("backreferences");
    expect(lintPattern("(?<!x)y")).toContain("lookbehind");
    expect(lintPattern("(")).toContain("invalid");
    expect(lintPattern("x".repeat(301))).toContain("longer than");
  });

  test("accepts ordinary patterns", () => {
    for (const p of ["\\b(fix|bug)s?\\b", "(ab)+", "(a+)?", "[(+*)]+", "\\(a+\\)+", "move .{0,30} to", "(\\w+ ){0,3}"]) expect(lintPattern(p)).toBeNull();
  });
});

const rules = (body: string) => parseRules(`size_by_length: { M: 20, L: 60 }\nignore: ['^/clear$']\nrules:\n${body}`);

describe("rules engine", () => {
  test("reports every problem at once", () => {
    expect(() => rules(`  - { id: a, kind: nope, any: ['x'] }\n  - { id: a, size: S, any: ['(a+)+'] }\n  - { id: B!, any: [] }`)).toThrow(
      /unknown kind[\s\S]*duplicate id[\s\S]*nested quantifier[\s\S]*id must match[\s\S]*needs kind or size[\s\S]*non-empty list/,
    );
  });

  test("kind and size by summed weight, ties to the earlier rule, `none` excludes", () => {
    const rs = rules([
      "  - { id: fix, kind: bugfix, any: ['\\bfix'] }",
      "  - { id: add, kind: feature, any: ['\\badd'] }",
      "  - { id: test, kind: test, weight: 0.5, any: ['\\btests?\\b'], none: ['\\bfix the tests'] }",
      "  - { id: test2, kind: test, weight: 0.6, any: ['\\bcoverage'] }",
      "  - { id: tiny, size: S, any: ['\\btypo'] }",
    ].join("\n"));
    expect(classify("fix and add", rs)).toEqual({ kind: "bugfix", size: "S", features: ["fix", "add", "len.S"] });
    expect(classify("add tests and coverage", rs)?.kind).toBe("test");
    expect(classify("fix the tests", rs)?.features).toEqual(["fix", "len.S"]);
    expect(classify("a typo " + "x".repeat(100), rs)?.size).toBe("S");
    expect(classify("x".repeat(30), rs)).toEqual({ kind: "unclassified", size: "M", features: ["len.M"] });
    expect(classify("x".repeat(60), rs)?.size).toBe("L");
  });

  test("ignored prompts get no label; matching sees only the first 500 chars", () => {
    const rs = rules("  - { id: fix, kind: bugfix, any: ['\\bfix\\b'] }");
    expect(classify("/clear", rs)).toBeNull();
    expect(classify("x ".repeat(300) + "fix", rs)?.kind).toBe("unclassified");
  });

  test("version changes with the rules", () => {
    const a = rules("  - { id: fix, kind: bugfix, any: ['fix'] }").version;
    expect(rules("  - { id: fix, kind: bugfix, any: ['fix'] }").version).toBe(a);
    expect(rules("  - { id: fix, kind: bugfix, any: ['fixes'] }").version).not.toBe(a);
  });

  test("shipped default rules parse and label typical prompts", () => {
    const rs = parseRules(readFileSync(DEFAULT_RULES, "utf8"));
    expect(classify("<command-name>/clear</command-name>", rs)).toBeNull();
    expect(classify("<command-name>/dev:wrapup</command-name>", rs)?.kind).toBe("chore");
    expect(classify("the login page crashes when I click save", rs)?.kind).toBe("bugfix");
    expect(classify("please add a dark mode toggle to settings", rs)?.kind).toBe("feature");
    expect(classify("let's continue with @_docs/NEXT-SESSION.md", rs)?.size).toBe("L");
    expect(classify("why does the cache miss here?", rs)?.kind).toBe("research");
  });
});
