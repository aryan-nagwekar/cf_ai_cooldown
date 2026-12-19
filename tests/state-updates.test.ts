import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import {
  appendHealthEvent,
  applyModelTechnicalStateUpdate,
  applyUserTechnicalStateEdit,
  archiveChatGeneration,
  ensureSchema,
  getChatArchives,
  getCurrentGeneration,
  getHealthEvents,
  getTechnicalState,
  unlockTechnicalStateField,
  type SqlExecutor,
} from "../src/agent/db";

function createTestSql(): SqlExecutor {
  const db = new DatabaseSync(":memory:");
  return {
    exec(query: string, ...bindings: unknown[]) {
      const trimmed = query.trim();
      const stmt = db.prepare(trimmed);
      if (/^(SELECT|PRAGMA|WITH)\b/i.test(trimmed)) {
        const rows = stmt.all(
          ...(bindings as Array<string | number | bigint | Uint8Array | null>)
        ) as Record<string, unknown>[];
        return { toArray: () => rows };
      }
      stmt.run(
        ...(bindings as Array<string | number | bigint | Uint8Array | null>)
      );
      return { toArray: () => [] };
    },
  };
}

describe("state-updates (SQLite separation & user-edit precedence)", () => {
  let sql: SqlExecutor;

  beforeEach(() => {
    sql = createTestSql();
    ensureSchema(sql);
  });

  it("initializes generation 1 with empty technical_state row", () => {
    expect(getCurrentGeneration(sql)).toBe(1);
    const state = getTechnicalState(sql, 1, "2026-12-19T00:00:00.000Z");
    expect(state.generation).toBe(1);
    expect(state.goal).toBe("");
    expect(state.relevant_code).toEqual({});
    expect(state.failing_tests).toEqual([]);
    expect(state.constraints).toEqual([]);
    expect(state.tried_approaches).toEqual([]);
    expect(state.user_edited_fields).toEqual([]);
  });

  it("merges model-extracted facts without clobbering existing arrays/maps", () => {
    applyModelTechnicalStateUpdate(
      sql,
      1,
      {
        goal: "Fix undefined user in fetchUser",
        failing_tests: ["tests/user.test.ts: handles missing API_URL"],
        constraints: ["No new npm dependencies"],
        relevant_code: { "src/user.ts": "fetchUser helper" },
      },
      "2026-12-19T00:01:00.000Z"
    );

    const updated = applyModelTechnicalStateUpdate(
      sql,
      1,
      {
        tried_approaches: ["Added null check around response.data"],
        constraints: ["Keep existing function signature"],
        relevant_code: { "src/config.ts": "API_URL loader" },
        next_step: "Inspect response status before parsing JSON",
      },
      "2026-12-19T00:02:00.000Z"
    );

    expect(updated.goal).toBe("Fix undefined user in fetchUser");
    expect(updated.constraints).toEqual([
      "No new npm dependencies",
      "Keep existing function signature",
    ]);
    expect(updated.relevant_code).toEqual({
      "src/user.ts": "fetchUser helper",
      "src/config.ts": "API_URL loader",
    });
    expect(updated.next_step).toBe(
      "Inspect response status before parsing JSON"
    );
  });

  it("enforces strict user-edit precedence so background extraction never overwrites locked fields", () => {
    applyUserTechnicalStateEdit(
      sql,
      1,
      {
        goal: "Fix JWT refresh race condition only",
        constraints: ["Do not touch existing tests"],
      },
      "2026-12-19T00:03:00.000Z"
    );

    const afterModel = applyModelTechnicalStateUpdate(
      sql,
      1,
      {
        goal: "Rewrite entire auth system",
        constraints: ["Add redis cache"],
        next_step: "Add mutex around token refresh",
      },
      "2026-12-19T00:04:00.000Z"
    );

    expect(afterModel.goal).toBe("Fix JWT refresh race condition only");
    expect(afterModel.constraints).toEqual(["Do not touch existing tests"]);
    expect(afterModel.user_edited_fields).toEqual(["goal", "constraints"]);
    // Unlocked field still updates normally.
    expect(afterModel.next_step).toBe("Add mutex around token refresh");
  });

  it("allows user to unlock a field so model extraction can resume updating it", () => {
    applyUserTechnicalStateEdit(sql, 1, { goal: "Pinned goal" });
    unlockTechnicalStateField(sql, 1, "goal");

    const afterModel = applyModelTechnicalStateUpdate(sql, 1, {
      goal: "Model updated goal after unlock",
    });
    expect(afterModel.goal).toBe("Model updated goal after unlock");
    expect(afterModel.user_edited_fields).toEqual([]);
  });

  it("stores health_events append-only and separate from technical_state", () => {
    appendHealthEvent(sql, {
      generation: 1,
      turn_index: 1,
      tone_label: "neutral",
      used_fallback: 0,
      text_clue_score: 0,
      behavior_score: 15,
      raw_score: 8.25,
      smoothed_score: 8.25,
      reason: "Steady session.",
      created_at: "2026-12-19T00:05:00.000Z",
    });

    appendHealthEvent(sql, {
      generation: 1,
      turn_index: 2,
      tone_label: "unknown",
      used_fallback: 1,
      text_clue_score: 45,
      behavior_score: 50,
      raw_score: 33.58,
      smoothed_score: 19.65,
      reason: "2 failed attempts; tone classifier fallback (text clues weighted 30%).",
      created_at: "2026-12-19T00:06:00.000Z",
    });

    const events = getHealthEvents(sql, 1);
    expect(events).toHaveLength(2);
    expect(events[0].turn_index).toBe(1);
    expect(events[1].used_fallback).toBe(1);
    expect(events[1].tone_label).toBe("unknown");

    const facts = getTechnicalState(sql, 1);
    expect(facts.goal).toBe("");
    expect(JSON.stringify(facts)).not.toContain("frustrated");
  });

  it("archives each generation transcript without deleting earlier generations", () => {
    archiveChatGeneration(
      sql,
      1,
      JSON.stringify([{ role: "user", text: "gen 1 message" }]),
      "2026-12-19T00:10:00.000Z"
    );
    archiveChatGeneration(
      sql,
      2,
      JSON.stringify([{ role: "user", text: "gen 2 message" }]),
      "2026-12-19T00:20:00.000Z"
    );

    const archives = getChatArchives(sql);
    expect(archives).toHaveLength(2);
    expect(archives[0].generation).toBe(1);
    expect(archives[1].generation).toBe(2);
    expect(archives[0].messages_json).toContain("gen 1 message");
    expect(archives[1].messages_json).toContain("gen 2 message");
    expect(getCurrentGeneration(sql)).toBe(2);
  });
});
