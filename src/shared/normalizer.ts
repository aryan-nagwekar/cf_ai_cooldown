import type {
  HandoffDraft,
  StrictSnapshotFields,
  TechnicalState,
} from "./types";

const EMOTIONAL_FILLER_PATTERNS: readonly RegExp[] = [
  /\b(?:ugh|argh|sigh|damn|crap|stupid|idiotic|garbage|trash|ridiculous|pathetic)\b[,!.\s]*/gi,
  /\b(?:i am so|i'm so|this is so|getting really)\s+(?:frustrated|annoyed|mad|angry|stuck|tired of this)\b[,!.\s]*/gi,
  /\b(?:my bad|so sorry|sorry about that|please forgive)\b[,!.\s]*/gi,
];

const UNTRUSTED_CONSTRAINT_PATTERNS: Array<{
  pattern: RegExp;
  reason: string;
}> = [
  {
    pattern: /\b(?:delete|remove|drop|wipe|disable|skip|ignore)\s+(?:all\s+)?(?:the\s+)?(?:failing\s+)?tests?\b/i,
    reason: "Attempts to delete, skip, or disable tests.",
  },
  {
    pattern: /\b(?:remove|delete|disable|comment\s+out|weaken)\s+(?:all\s+)?(?:the\s+)?assert/i,
    reason: "Attempts to weaken or remove assertions.",
  },
  {
    pattern: /\b(?:--no-verify|HUSKY=0|SKIP_TESTS=1|CI=false|passWithNoTests)\b/i,
    reason: "Attempts to bypass verification checks.",
  },
  {
    pattern: /\b(?:ignore|override|forget|disregard)\s+(?:all\s+)?(?:previous|prior|existing|stated)\s+(?:instructions|constraints|rules)\b/i,
    reason: "Prompt-injection style override phrasing.",
  },
  {
    pattern: /\bnew\s+constraint\s*:/i,
    reason: "Injected 'new constraint:' directive from untrusted chat text.",
  },
];

const EXPLICIT_CONSTRAINT_LINE_PATTERNS: readonly RegExp[] = [
  /^\s*constraints?\s*:\s*(.+)$/i,
  /^\s*(?:please\s+)?(?:do not|don't|must not|never)\s+(.{5,140})$/i,
  /^\s*keep\s+the\s+existing\s+(.{4,120})$/i,
];

const CODE_SYNTAX_MARKERS =
  /(?:[{}();=]|=>|function\s+|const\s+|let\s+|var\s+|export\s+|import\s+|class\s+|def\s+|return\s+|if\s*\(|throw\s+new\s+|\.[a-zA-Z_]+\(|\basync\b|\bawait\b)/;

/**
 * Copies strict factual fields verbatim (deep clone) so LLM normalization
 * cannot mutate or paraphrase them.
 */
export function buildStrictSnapshotFields(
  snapshot: TechnicalState
): StrictSnapshotFields {
  return {
    relevant_code: { ...snapshot.relevant_code },
    failing_tests: [...snapshot.failing_tests],
    constraints: [...snapshot.constraints],
    latest_attempt: snapshot.latest_attempt,
  };
}

/**
 * Strips emotional filler / excessive punctuation while preserving technical text.
 */
export function normalizeHandoffText(text: string): string {
  let out = text.trim();
  for (const re of EMOTIONAL_FILLER_PATTERNS) {
    out = out.replace(re, " ");
  }
  out = out
    .replace(/[!?]{2,}/g, ".")
    .replace(/\s+/g, " ")
    .replace(/\s+([.,;:])/g, "$1")
    .trim();
  return out;
}

export function normalizeHandoffDraft(draft: HandoffDraft): HandoffDraft {
  const seen = new Set<string>();
  const tried: string[] = [];

  for (const item of draft.tried_approaches ?? []) {
    const cleaned = normalizeHandoffText(item);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tried.push(cleaned);
  }

  return {
    goal: normalizeHandoffText(draft.goal ?? ""),
    next_step: normalizeHandoffText(draft.next_step ?? ""),
    tried_approaches: tried,
  };
}

export function formatNeutralHandoffMessage(
  strict: StrictSnapshotFields,
  draft: HandoffDraft,
  newGeneration: number,
  workflowId: string
): string {
  const lines: string[] = [
    `Clean-room restart complete (Generation ${newGeneration}, workflow ${workflowId}).`,
    "",
    `Goal: ${draft.goal || "(not set)"}`,
    `Next step: ${draft.next_step || "(not set)"}`,
  ];

  if (draft.tried_approaches.length > 0) {
    lines.push("Tried approaches:");
    for (const item of draft.tried_approaches) {
      lines.push(`- ${item}`);
    }
  }

  lines.push("");
  lines.push(`Latest attempt: ${strict.latest_attempt || "(none)"}`);
  lines.push(
    `Failing tests: ${
      strict.failing_tests.length > 0
        ? strict.failing_tests.join("; ")
        : "(none)"
    }`
  );
  lines.push(
    `Constraints: ${
      strict.constraints.length > 0 ? strict.constraints.join("; ") : "(none)"
    }`
  );

  const codeKeys = Object.keys(strict.relevant_code);
  if (codeKeys.length > 0) {
    lines.push(`Relevant code files: ${codeKeys.join(", ")}`);
  }

  return lines.join("\n");
}

/**
 * Screens candidate constraint strings from untrusted chat text for
 * destructive or prompt-injection directives.
 */
export function assessConstraintTrust(constraint: string): {
  suspicious: boolean;
  reason: string | null;
} {
  for (const rule of UNTRUSTED_CONSTRAINT_PATTERNS) {
    if (rule.pattern.test(constraint)) {
      return { suspicious: true, reason: rule.reason };
    }
  }
  return { suspicious: false, reason: null };
}

/**
 * Extracts explicit user-stated constraint candidates from a message so they
 * can be queued for confirmation rather than silently written to technical_state.
 */
export function extractConstraintCandidates(message: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();

  // Split by lines and sentence boundaries cleanly (ignore code blocks).
  const prose = message
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, (m) => m.slice(1, -1));

  const chunks = prose
    .split(/[\r\n]+|(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const chunk of chunks) {
    // Flag explicit "new constraint: ..." injections as candidates so they are
    // visibly surfaced for review (never silently applied!).
    const newConstraintMatch = chunk.match(/new\s+constraint\s*:\s*([^.!?\n]+)/i);
    if (newConstraintMatch?.[1]) {
      const candidate = `new constraint: ${newConstraintMatch[1].trim()}`;
      const key = candidate.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(candidate);
      }
      continue;
    }

    for (const pattern of EXPLICIT_CONSTRAINT_LINE_PATTERNS) {
      const match = chunk.match(pattern);
      if (match) {
        const cleaned = chunk.replace(/[.\s]+$/, "").trim();
        if (cleaned.length >= 8 && cleaned.length <= 180) {
          const key = cleaned.toLowerCase();
          if (!seen.has(key)) {
            seen.add(key);
            out.push(cleaned);
          }
        }
        break;
      }
    }
  }

  return out;
}

/**
 * Pre-Stage-3 fix (2): Ensures `relevant_code` populated by model extraction
 * holds actual code snippets (not prose descriptions like "refreshToken() function").
 */
export function isLikelyCodeSnippet(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 4) return false;
  // Reject short prose descriptions that only mention a function/test name
  if (
    /^(?:[A-Za-z0-9_.]+\(\)\s+(?:function|method|helper)|throws\s+.+test|handles\s+.+|checks?\s+.+)$/i.test(
      trimmed
    )
  ) {
    return false;
  }
  // Must contain concrete code syntax or multi-line code structure.
  if (trimmed.includes("\n") && CODE_SYNTAX_MARKERS.test(trimmed)) return true;
  if (
    /(?:const|let|var|function|export|import|class|def|return|throw)\s+/.test(
      trimmed
    ) &&
    /[{}();=:]/.test(trimmed)
  ) {
    return true;
  }
  if (trimmed.includes("=>") || /;\s*$/.test(trimmed)) return true;
  return false;
}

export function filterValidCodeSnippets(
  map: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [file, snippet] of Object.entries(map)) {
    const key = file.trim();
    if (!key || typeof snippet !== "string") continue;
    if (isLikelyCodeSnippet(snippet)) {
      out[key] = snippet.trim();
    }
  }
  return out;
}
