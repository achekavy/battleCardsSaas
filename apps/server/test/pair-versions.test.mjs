import assert from "node:assert/strict";
import test from "node:test";
import { overlayFragments, saveMaterialDraft, saveMaterialVerification } from "../src/materials/versions.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";
import { smallPairWorld } from "./helpers/pair-run.mjs";

test("partial rows keep their addresses, wording and original proofs", () => {
  const untouched = { locator: "s5.row:terms", text: "Term runs for a year.", evidence: ["original"] };
  const before = [{ locator: "s5.row:price", text: "Old price." }, untouched];
  const changed = { locator: "s5.row:price", text: "New price.", evidence: ["fresh"] };
  assert.deepEqual(overlayFragments(before, [changed]), [changed, untouched]);
  assert.equal(overlayFragments(before, [changed])[1], untouched);
  assert.deepEqual(overlayFragments(before, [], ["s5.row:price"]), [untouched]);
});

test("draft versions and verdicts are private, repeatable and bound to actual support", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { deps, create, snapshots } = await smallPairWorld(pools);
  await create("W_A");
  await create("W_B");
  const fact = snapshots.alpha.sections[0].facts.find(({ predicate }) => predicate === "product.job");
  const link = { materialKey: "brief", locator: "s1.row:job", claimVersionIds: [fact.versionId] };
  const draft = {
    draftId: "same-draft", workspaceId: "W_A", brief: { sections: [{ n: 1, markdown: fact.value.text }] },
    theses: [link], calculations: [], topicGaps: [], questions: [], basis: { sellerAsOf: snapshots.alpha.asOf }, state: "partial",
  };
  const artifact = { draft, evidence: [{ materialKey: "brief", locator: link.locator, evidenceIds: [fact.evidence[0].evidenceId] }] };
  const stage = await saveMaterialDraft(deps.ws, "W_A", "same-stage", artifact);
  assert.equal(stage.versions[0].status, "draft");
  assert.deepEqual(await saveMaterialDraft(deps.ws, "W_A", "same-stage", artifact), stage);
  const verification = { draftId: draft.draftId, pass: true, formatErrors: [],
    theses: [{ materialKey: "brief", locator: link.locator, verdict: "supported" }] };
  await assert.rejects(saveMaterialVerification(deps.ws, "W_B", "same-stage", verification), { code: "version_unavailable" });
  await assert.rejects(saveMaterialVerification(deps.ws, "W_A", "same-stage", { ...verification, theses: [] }), { code: "incomplete_verification" });
  await assert.rejects(saveMaterialDraft(deps.ws, "W_A", "forged-proof", {
    ...artifact, evidence: [{ ...artifact.evidence[0], evidenceIds: ["unproven"] }],
  }), { code: "foreign_evidence" });
  const passed = await saveMaterialVerification(deps.ws, "W_A", "same-stage", verification);
  assert.equal(passed.versions[0].status, "verified");
  assert.equal(passed.versions[0].id, stage.versions[0].id);
  await saveMaterialDraft(deps.ws, "W_A", "refused", artifact);
  const refused = await saveMaterialVerification(deps.ws, "W_A", "refused", {
    ...verification, pass: false, theses: [{ ...verification.theses[0], verdict: "unsupported" }],
  });
  assert.equal(refused.versions[0].status, "failed");
});
