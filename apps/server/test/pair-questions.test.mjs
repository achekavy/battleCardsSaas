import assert from "node:assert/strict";
import test from "node:test";
import { queuePublicQuestion } from "../src/ops/questions.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";
import { datedNow, smallPairWorld } from "./helpers/pair-run.mjs";

test("two local intents start one public question with no local keys or prose", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { deps, productIds } = await smallPairWorld(pools);
  const question = {
    key: "workspace-local-one", productId: productIds.alpha, section: 4, predicate: "integration.action",
    subject: { system: "hubspot", object: "company", action: "create-in", mode: "automatic" }, ask: "plans",
  };
  const options = { now: datedNow(), budget: { maxSearches: 0, maxFetches: 0, deadline: "2026-12-24T01:00:00Z" } };
  const [one, two] = await Promise.all([
    queuePublicQuestion(deps, question, options),
    queuePublicQuestion(deps, { ...question, key: "workspace-local-two" }, options),
  ]);
  assert.equal(one.questionId, two.questionId);
  const { rows } = await deps.ops.query("SELECT workspace_id,payload FROM ops.job");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].workspace_id, null);
  assert.deepEqual(rows[0].payload.questionIds, [one.questionId]);
  assert.ok(!JSON.stringify(rows).includes("workspace-local"));
  await assert.rejects(queuePublicQuestion(deps, { ...question, text: "A private request" }, options));
  await assert.rejects(queuePublicQuestion(deps, { ...question, subject: { ...question.subject, plan: "wrong-plan" } }, options));
});
