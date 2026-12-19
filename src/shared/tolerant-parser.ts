export type TolerantParseResult<T = unknown> =
  | { ok: true; value: T; extracted: string }
  | { ok: false; error: string; extracted: string | null };

/**
 * Removes markdown code fences while preserving their inner content.
 * Handles tagged fences (```json, ```JSON, etc.) and untagged/unclosed fences.
 */
export function stripMarkdownFences(raw: string): string {
  const closedFenceRegex = /```(?:[a-zA-Z0-9_-]+)?\s*\r?\n([\s\S]*?)```/g;
  if (closedFenceRegex.test(raw)) {
    return raw.replace(closedFenceRegex, (_match, inner: string) => `\n${inner}\n`);
  }

  // Handle single-line fenced blocks like ```json {"a":1} ```
  const inlineFenceRegex = /```(?:[a-zA-Z0-9_-]+)?\s*([\s\S]*?)```/g;
  if (inlineFenceRegex.test(raw)) {
    return raw.replace(inlineFenceRegex, (_match, inner: string) => ` ${inner} `);
  }

  // Handle unclosed opening or stray closing fences
  return raw
    .replace(/^\s*```(?:[a-zA-Z0-9_-]+)?\s*\r?\n?/, "")
    .replace(/\r?\n?\s*```\s*$/, "");
}

/**
 * Extracts fenced code block interiors if present (prioritized before scanning raw prose).
 */
function extractFenceBodies(raw: string): string[] {
  const bodies: string[] = [];
  const regex = /```(?:json|JSON|[a-zA-Z0-9_-]+)?\s*\r?\n?([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(raw)) !== null) {
    if (match[1]?.trim()) {
      bodies.push(match[1]);
    }
  }
  return bodies;
}

/**
 * Finds the first balanced JSON object (`{...}`) or array (`[...]`) block in text,
 * correctly ignoring braces/brackets inside quoted JSON strings and handling escapes.
 */
export function extractFirstJsonBlock(raw: string): string | null {
  const start = findJsonStart(raw);
  if (start === -1) return null;

  const stack: string[] = [];
  let inString = false;
  let escaped = false;

  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];

    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === "{") {
      stack.push("}");
    } else if (ch === "[") {
      stack.push("]");
    } else if (ch === "}" || ch === "]") {
      if (stack.length === 0) continue;
      const expected = stack[stack.length - 1];
      if (ch === expected) {
        stack.pop();
        if (stack.length === 0) {
          return raw.slice(start, i + 1);
        }
      } else {
        // Mismatched closer; stop this candidate cleanly.
        return null;
      }
    }
  }

  return null;
}

function findJsonStart(text: string): number {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{" || ch === "[") {
      return i;
    }
  }
  return -1;
}

/**
 * Tolerantly parses JSON returned by an LLM:
 * 1. Strips Markdown fences (prioritizing fenced JSON blocks if prose also has braces).
 * 2. Ignores leading and trailing prose.
 * 3. Extracts the first balanced `{...}` or `[...]` block before `JSON.parse`.
 */
export function parseJsonTolerant<T = unknown>(raw: string): TolerantParseResult<T> {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return { ok: false, error: "Empty input", extracted: null };
  }

  // First try any fenced code blocks so `{note}` in leading prose doesn't shadow ```json {...}```.
  const fenceBodies = extractFenceBodies(raw);
  for (const body of fenceBodies) {
    const extracted = extractFirstJsonBlock(body);
    if (!extracted) continue;
    try {
      const value = JSON.parse(extracted) as T;
      return { ok: true, value, extracted };
    } catch {
      // Keep looking in remaining blocks or fall back to full fence-stripped input.
    }
  }

  const stripped = stripMarkdownFences(raw);
  const extracted = extractFirstJsonBlock(stripped);
  if (!extracted) {
    return {
      ok: false,
      error: "No balanced JSON object or array found",
      extracted: null,
    };
  }

  try {
    const value = JSON.parse(extracted) as T;
    return { ok: true, value, extracted };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: `JSON.parse failed: ${message}`,
      extracted,
    };
  }
}
