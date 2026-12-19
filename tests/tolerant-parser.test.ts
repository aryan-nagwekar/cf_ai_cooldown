import { describe, expect, it } from "vitest";
import {
  extractFirstJsonBlock,
  parseJsonTolerant,
  stripMarkdownFences,
} from "../src/shared/tolerant-parser";

describe("tolerant-parser", () => {
  it("parses clean JSON objects and arrays", () => {
    const obj = parseJsonTolerant<{ tone: string }>('{"tone":"neutral"}');
    expect(obj.ok).toBe(true);
    if (obj.ok) expect(obj.value).toEqual({ tone: "neutral" });

    const arr = parseJsonTolerant<number[]>("[1, 2, 3]");
    expect(arr.ok).toBe(true);
    if (arr.ok) expect(arr.value).toEqual([1, 2, 3]);
  });

  it("strips ```json markdown fences and ignores surrounding prose", () => {
    const raw = [
      "Sure! Here is the extracted state:",
      "```json",
      '{"goal": "Fix auth bug", "failing_tests": ["auth.test.ts"]}',
      "```",
      "Let me know if you need anything else.",
    ].join("\n");

    const res = parseJsonTolerant<{ goal: string; failing_tests: string[] }>(raw);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value).toEqual({
        goal: "Fix auth bug",
        failing_tests: ["auth.test.ts"],
      });
    }
  });

  it("prioritizes fenced JSON over braces appearing in leading prose", () => {
    const raw = [
      "Note: replace {placeholder} carefully before running.",
      "```json",
      '{"tone": "frustrated"}',
      "```",
    ].join("\n");

    const res = parseJsonTolerant<{ tone: string }>(raw);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value).toEqual({ tone: "frustrated" });
    }
  });

  it("handles nested objects and braces/escaped quotes inside JSON strings", () => {
    const raw =
      'Output follows:\n{"goal":"Fix {broken} \\"quote\\" case","meta":{"arr":[1,{"k":"v"}]}}\nDone.';
    const res = parseJsonTolerant<{
      goal: string;
      meta: { arr: unknown[] };
    }>(raw);

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.goal).toBe('Fix {broken} "quote" case');
      expect(res.value.meta.arr).toEqual([1, { k: "v" }]);
    }
  });

  it("extracts the first balanced block when multiple blocks appear", () => {
    const extracted = extractFirstJsonBlock('first {"a":1} second {"b":2}');
    expect(extracted).toBe('{"a":1}');
  });

  it("handles unclosed markdown fences gracefully", () => {
    const stripped = stripMarkdownFences('```json\n{"ok":true}');
    expect(stripped.trim()).toBe('{"ok":true}');

    const res = parseJsonTolerant<{ ok: boolean }>('```json\n{"ok":true}');
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value).toEqual({ ok: true });
  });

  it("returns ok=false on empty or unbalanced input without throwing", () => {
    expect(parseJsonTolerant("").ok).toBe(false);
    expect(parseJsonTolerant("No JSON here at all").ok).toBe(false);
    expect(parseJsonTolerant('{"unclosed": [1, 2').ok).toBe(false);
  });
});
