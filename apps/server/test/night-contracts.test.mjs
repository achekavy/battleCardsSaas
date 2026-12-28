import assert from "node:assert/strict";
import test from "node:test";
import { validateNightReport, validateTriage } from "../src/contracts/validate.mjs";

const report = {
  nightId: "night-2026-03-02",
  startedAt: "2026-03-02T02:00:00Z",
  finishedAt: "2026-03-02T03:10:00Z",
  plannedProducts: 6,
  products: { done: 4, partial: 1, failed: 0, skipped: 1 },
  sources: { checked: 40, unchanged: 35, changed: 3, unreachable: 2 },
  changes: 3,
  rebuilds: { workspaces: 1, materials: 2, withdrawn: 0, failed: 0 },
  costUsd: { model: 1.25, search: 0.4, byPurpose: { triage: 0.1, recheck: 1.15, discover: 0.4 } },
};

const triage = {
  relevant: true,
  sections: [2, 4],
  reason: "changed_condition",
};

function rejectsAt(validate, value, path) {
  assert.throws(() => validate(value), (error) => {
    assert.equal(error.name, "ContractError");
    assert.ok(error.issues.some((issue) => issue.path === path), error.message);
    return true;
  });
}

function without(object, key) {
  const copy = { ...object };
  delete copy[key];
  return copy;
}

test("night report accepts a complete night and an unfinished one", () => {
  assert.deepEqual(validateNightReport(report), report);
  const running = without(report, "finishedAt");
  assert.deepEqual(validateNightReport(running), running);
});

test("night report rejects an extra nested field", () => {
  const value = { ...report, products: { ...report.products, extra: 1 } };
  rejectsAt(validateNightReport, value, "/products/extra");
});

test("night report rejects a negative counter", () => {
  const value = { ...report, sources: { ...report.sources, changed: -1 } };
  rejectsAt(validateNightReport, value, "/sources/changed");
});

test("night report rejects a missing required block and an unknown purpose in costs", () => {
  rejectsAt(validateNightReport, without(report, "rebuilds"), "/rebuilds");
  const value = { ...report, costUsd: { ...report.costUsd, byPurpose: { guess: 0.1 } } };
  rejectsAt(validateNightReport, value, "/costUsd/byPurpose");
});

test("triage accepts a relevant change and an irrelevant page", () => {
  assert.deepEqual(validateTriage(triage), triage);
  const noise = { relevant: false, sections: [], reason: "testimonial" };
  assert.deepEqual(validateTriage(noise), noise);
});

test("triage rejects an unknown sort reason", () => {
  rejectsAt(validateTriage, { ...triage, reason: "looks_important" }, "/reason");
});

test("triage rejects sections outside 1-8, repeats and extra fields", () => {
  rejectsAt(validateTriage, { ...triage, sections: [9] }, "/sections/0");
  rejectsAt(validateTriage, { ...triage, sections: [2, 2] }, "/sections");
  rejectsAt(validateTriage, { ...triage, note: "x" }, "/note");
});
