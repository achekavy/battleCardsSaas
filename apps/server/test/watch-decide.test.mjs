import assert from "node:assert/strict";
import test from "node:test";
import { decidePage } from "../src/watch/decide.mjs";

// No database, no network: every case is a plain object. Expected actions are written by hand from
// the table in docs/design/nightly-refresh.md («Решение по странице»), not computed from the code.

const H1 = "hash-one";
const H2 = "hash-two";
const found = (...keys) => keys.map((key) => ({ key, found: true }));
const missing = (...keys) => keys.map((key) => ({ key, found: false }));

function input(overrides) {
  return {
    outcome: "read",
    state: "ok",
    baselineHash: H1,
    textHash: H1,
    diffTooLarge: false,
    excerpts: found("a", "b"),
    ...overrides,
  };
}

test("read, text unchanged, all excerpts found: confirm all, no model", () => {
  assert.deepEqual(decidePage(input({})), { kind: "confirm", keys: ["a", "b"], moveBaseline: true });
});

test("read, text unchanged, some excerpts missing: confirm only the found ones, no model", () => {
  const result = decidePage(input({ excerpts: [{ key: "a", found: true }, { key: "b", found: false }] }));
  assert.deepEqual(result, { kind: "confirm", keys: ["a"], moveBaseline: true });
});

test("read, text unchanged, repeated night: same answer, never triage or recheck", () => {
  const first = decidePage(input({ baselineHash: H1, textHash: H1 }));
  const second = decidePage(input({ baselineHash: H1, textHash: H1 }));
  assert.deepEqual(second, first);
  assert.equal(second.kind, "confirm");
});

test("read, text changed, all excerpts on place, small diff: triage", () => {
  assert.deepEqual(decidePage(input({ textHash: H2 })), { kind: "triage" });
});

test("read, text changed, diff over the limit: recheck even when excerpts are on place", () => {
  assert.deepEqual(decidePage(input({ textHash: H2, diffTooLarge: true })), { kind: "recheck" });
});

test("read, text changed, some excerpts missing: recheck", () => {
  const result = decidePage(input({ textHash: H2, excerpts: [{ key: "a", found: true }, { key: "b", found: false }] }));
  assert.deepEqual(result, { kind: "recheck" });
});

test("first watcher read (no baseline), all excerpts found: confirm, baseline moves, no diff needed", () => {
  const result = decidePage(input({ baselineHash: null, textHash: H2, diffTooLarge: true }));
  assert.deepEqual(result, { kind: "confirm", keys: ["a", "b"], moveBaseline: true });
});

test("first watcher read (no baseline), some excerpts missing: recheck", () => {
  const result = decidePage(input({ baselineHash: null, textHash: H2, excerpts: missing("a") }));
  assert.deepEqual(result, { kind: "recheck" });
});

test("previous processing failed: recheck even when the text did not change", () => {
  const result = decidePage(input({ state: "processing_failed", textHash: H1 }));
  assert.deepEqual(result, { kind: "recheck" });
});

test("partial: confirm only excerpts found on the available part, no model, baseline stays", () => {
  const result = decidePage(input({
    outcome: "partial",
    textHash: H2,
    excerpts: [{ key: "a", found: true }, { key: "b", found: false }],
  }));
  assert.deepEqual(result, { kind: "confirm", keys: ["a"], moveBaseline: false });
});

test("partial with changed text and no excerpt found: nothing to confirm, still no model", () => {
  const result = decidePage(input({ outcome: "partial", textHash: H2, excerpts: missing("a", "b") }));
  assert.deepEqual(result, { kind: "confirm", keys: [], moveBaseline: false });
});

test("unreachable, empty, blocked: only the attempt, whatever the state or text", () => {
  for (const outcome of ["unreachable", "empty", "blocked"]) {
    assert.deepEqual(decidePage(input({ outcome, textHash: H2, state: "processing_failed" })), { kind: "attempt_only" });
    assert.deepEqual(decidePage(input({ outcome, baselineHash: null })), { kind: "attempt_only" });
  }
});

test("six nights in a row, one step each", () => {
  // Night 1: first read, excerpts found — confirmed without model, baseline is H1.
  assert.deepEqual(
    decidePage(input({ baselineHash: null, textHash: H1 })),
    { kind: "confirm", keys: ["a", "b"], moveBaseline: true },
  );
  // Night 2: same text — confirmed again, no model.
  assert.deepEqual(decidePage(input({ textHash: H1 })), { kind: "confirm", keys: ["a", "b"], moveBaseline: true });
  // Night 3: site down — attempt only, baseline and facts stay.
  assert.deepEqual(decidePage(input({ outcome: "unreachable", textHash: null })), { kind: "attempt_only" });
  // Night 4: text changed, excerpts on place, small diff — sorting.
  assert.deepEqual(decidePage(input({ textHash: H2 })), { kind: "triage" });
  // Night 5: text changed again, one excerpt gone — model.
  assert.deepEqual(
    decidePage(input({ textHash: H2, excerpts: [{ key: "a", found: true }, { key: "b", found: false }] })),
    { kind: "recheck" },
  );
  // Night 6: the model call failed in night 5 (processing_failed), text unchanged — model again at once.
  assert.deepEqual(decidePage(input({ state: "processing_failed", textHash: H2 })), { kind: "recheck" });
});
