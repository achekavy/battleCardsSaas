import { readFileSync } from "node:fs";
import { validateFindingBatch } from "../../src/contracts/validate.mjs";
import { acceptBatch } from "../../src/intake/accept.mjs";
import { buildBatch } from "./intake.mjs";

function readFixture(name) {
  return JSON.parse(readFileSync(new URL(`../fixtures/preview/${name}.json`, import.meta.url), "utf8"));
}

export const pages = readFixture("pages");
export const batches = readFixture("batches");
export const expected = readFixture("expected");
export const timeline = readFixture("timeline");

const lookup = async () => [{ address: "93.184.216.34", family: 4 }];

export function previewBatch(name, productId) {
  const { pages: pageKeys, evidence = [], target, identity, events = [], mentions = [], claims = [], gaps = [], sections } =
    structuredClone(batches[name]);
  const fixture = buildBatch({
    productId,
    pages: pageKeys.map((key) => pages[key]),
    quotes: evidence.map(({ page, ...quote }) => ({ ...quote, page: pageKeys.indexOf(page) })),
    claims,
    scope: (sections ?? [1]).map(String),
  });
  const { batch, run } = fixture;
  Object.assign(batch, { events, mentions, gaps });
  if (target) {
    delete batch.productId;
    if (identity) batch.identity = identity;
    run.task = { taskId: batch.taskId, mode: "identify", target: { url: target } };
  } else {
    run.task.sections = sections;
  }
  validateFindingBatch(batch);
  return fixture;
}

export function deliverPreview(kb, { batch, run }) {
  const finishedAt = Math.max(...batch.attempts.map((attempt) => Date.parse(attempt.finishedAt)));
  return acceptBatch(kb, batch, run, { lookup, now: () => new Date(finishedAt + 1) });
}
