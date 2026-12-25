import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { validateUsageRecord } from "../src/contracts/validate.mjs";
import { createBudget, PairCallError } from "../src/pair/messages.mjs";
import { buildFitInput, evaluateFit, FIT_INSTRUCTION } from "../src/preview/fit.mjs";
import { fitSchema } from "../src/preview/fit-schema.mjs";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/preview/fit.json", import.meta.url), "utf8"));
const pair = JSON.parse(readFileSync(new URL("./fixtures/pair/messages.json", import.meta.url), "utf8"));
const settings = { ...pair.settings, tariff: pair.tariff };
const { snapshots, job } = fixture;
const seller = snapshots.snitcher;

function fakeClient(reply) {
  const calls = [];
  return {
    calls,
    messages: {
      async create(request) {
        calls.push(request);
        if (reply instanceof Error) throw reply;
        const text = typeof reply === "string" ? reply : JSON.stringify(reply);
        return { id: "msg", type: "message", role: "assistant", model: settings.model, content: [{ type: "text", text }], stop_reason: "end_turn", usage: pair.usage };
      },
    },
  };
}

const answer = (fit, keys = {}) => ({ fit, buyerKeys: [], jobKeys: [], limitKeys: [], evidenceKeys: [], scenario: "When the buyer needs visiting companies in the CRM.", ...keys });

async function assess(candidate, reply, options = {}) {
  const client = fakeClient(reply);
  const usage = [];
  const result = await evaluateFit({
    seller, candidate, job, region: options.region ?? "EU", previous: options.previous ?? null,
    call: {
      client, settings, budget: createBudget(5), jobId: "job-fit-1", workspaceId: "ws-preview-1",
      now: () => new Date("2026-12-24T10:00:00Z"), createCallId: () => "call-1",
      onUsage: async (entry) => usage.push(entry),
    },
  });
  return { result, client, usage };
}

test("the model sees only public facts with local keys and the job, without tools or IDs", async () => {
  const { input, index } = buildFitInput({ seller, candidate: snapshots.leadfeeder, job });
  assert.deepEqual(input.seller.facts.map((fact) => `${fact.key} ${fact.predicate}`), [
    "a1 integration.action", "a2 plan.limit", "a3 product.buyer", "a4 product.job", "a5 product.market",
  ]);
  assert.deepEqual(input.candidate.facts.map((fact) => `${fact.key} ${fact.predicate}`), ["b1 integration.action", "b2 product.buyer", "b3 product.job"]);
  assert.equal(index.size, 8);

  const { client, usage, result } = await assess(snapshots.leadfeeder, answer("direct", { buyerKeys: ["a3", "b2"], jobKeys: ["a4", "b3"], evidenceKeys: ["a4", "b3"] }));
  const [request] = client.calls;
  assert.equal(request.system, FIT_INSTRUCTION);
  assert.deepEqual(request.output_config.format.schema, fitSchema);
  assert.ok(!("tools" in request));
  const content = request.messages[0].content;
  for (const hidden of ["ws-preview-1", "job-fit-1", "claimId", "versionId", "https://", "evidence", "leadfeeder-c", "snitcher-v"]) {
    assert.ok(!content.includes(hidden), hidden);
  }
  assert.equal(usage.length, 1);
  assert.equal(validateUsageRecord(usage[0].record).purpose, "build");
  assert.equal(usage[0].record.workspaceId, "ws-preview-1");
  assert.equal(usage[0].record.productId, "leadfeeder");

  // Synonymous job wording is accepted when both sides have witnesses; code maps keys back to versions.
  assert.equal(result.fit, "direct");
  assert.deepEqual(result.witnesses.job.map((ref) => `${ref.side}:${ref.versionId}`), ["seller:snitcher-v2", "candidate:leadfeeder-v7"]);
  assert.deepEqual(result.modules, []);
  assert.match(result.fingerprint, /^[0-9a-f]{64}$/);
});

test("a platform and a developer API with different jobs are not alternatives", async () => {
  const none = await assess(snapshots.snitcherApi, answer("none", { evidenceKeys: ["a4", "b2"] }));
  assert.equal(none.result.fit, "none");
  // Claiming a shared job with witnesses from one side only is not proof.
  const oneSided = await assess(snapshots.snitcherApi, answer("direct", { buyerKeys: ["a3", "b1"], jobKeys: ["a4"], evidenceKeys: ["a4"] }));
  assert.deepEqual([oneSided.result.fit, oneSided.result.reason], ["unclear", "no_job_witness"]);
  // Excluding a candidate needs a fact of the candidate too, not only the seller's own job.
  for (const evidenceKeys of [[], ["a4"]]) {
    const bare = await assess(snapshots.snitcherApi, answer("none", { evidenceKeys }));
    assert.deepEqual([bare.result.fit, bare.result.reason], ["unclear", "no_evidence"], evidenceKeys.join());
  }
});

test("a module is a narrow replacement only with its limiting condition", async () => {
  const narrow = await assess(snapshots.hubspotIntent, answer("narrow", { buyerKeys: ["a3", "b2"], jobKeys: ["a4", "b3"], limitKeys: ["b1"], evidenceKeys: ["b3", "b1"] }));
  assert.equal(narrow.result.fit, "narrow");
  assert.deepEqual(narrow.result.modules, ["Buyer Intent"]);
  assert.deepEqual(narrow.result.witnesses.limit.map((ref) => ref.versionId), ["hubspot-v16"]);

  const noLimit = await assess(snapshots.hubspotIntent, answer("narrow", { buyerKeys: ["a3", "b2"], jobKeys: ["a4", "b3"], evidenceKeys: ["b3"] }));
  assert.deepEqual([noLimit.result.fit, noLimit.result.reason], ["unclear", "narrow_without_limit"]);
  // a2 is the seller's own plan limit: it says nothing about when the candidate replaces the seller.
  const sellerLimit = await assess(snapshots.hubspotIntent, answer("narrow", { buyerKeys: ["a3", "b2"], jobKeys: ["a4", "b3"], limitKeys: ["a2"], evidenceKeys: ["b3"] }));
  assert.deepEqual([sellerLimit.result.fit, sellerLimit.result.reason], ["unclear", "narrow_without_limit"]);
  const directWithLimit = await assess(snapshots.hubspotIntent, answer("direct", { buyerKeys: ["a3", "b2"], jobKeys: ["a4", "b3"], limitKeys: ["b1"], evidenceKeys: ["b3"] }));
  assert.deepEqual([directWithLimit.result.fit, directWithLimit.result.reason], ["unclear", "limit_not_applied"]);
});

test("a US-only capability is not extended to another market", async () => {
  const claimed = answer("direct", { buyerKeys: ["a3", "b1"], jobKeys: ["a4", "b2"], evidenceKeys: ["b2"] });
  const eu = await assess(snapshots.rb2b, claimed, { region: "EU" });
  assert.deepEqual([eu.result.fit, eu.result.reason], ["unclear", "limit_not_applied"]);
  const us = await assess(snapshots.rb2b, claimed, { region: "us" });
  assert.equal(us.result.fit, "direct");
  // An unknown context region does not prove the US-only witness applies.
  const unknown = await evaluateFit({
    seller, candidate: snapshots.rb2b, job, region: null,
    call: { client: fakeClient(claimed), settings, budget: createBudget(5), jobId: "job-fit-3", workspaceId: "ws-preview-1" },
  });
  assert.deepEqual([unknown.fit, unknown.reason], ["unclear", "limit_not_applied"]);
  // The seller's witness counts the same way: a US-only seller job is no basis for a full replacement in the EU.
  const usSeller = structuredClone(seller);
  usSeller.sections[0].facts.find((fact) => fact.predicate === "product.job").conditions = { region: "US" };
  const sellerSide = await evaluateFit({
    seller: usSeller, candidate: snapshots.leadfeeder, job, region: "EU",
    call: { client: fakeClient(answer("direct", { buyerKeys: ["a3", "b2"], jobKeys: ["a4", "b3"], evidenceKeys: ["b3"] })), settings, budget: createBudget(5), jobId: "job-fit-4", workspaceId: "ws-preview-1" },
  });
  assert.deepEqual([sellerSide.fit, sellerSide.reason], ["unclear", "limit_not_applied"]);
  const reserve = await assess(snapshots.rb2b, answer("narrow", { buyerKeys: ["a3", "b1"], jobKeys: ["a4", "b2"], limitKeys: ["b3"], evidenceKeys: ["b2", "b3"] }), { region: "EU" });
  assert.equal(reserve.result.fit, "narrow");
});

test("wrong keys, missing buyers and malformed answers become unclear", async () => {
  const unknownKey = await assess(snapshots.leadfeeder, answer("direct", { buyerKeys: ["a3", "b9"], jobKeys: ["a4", "b3"], evidenceKeys: ["b3"] }));
  assert.deepEqual([unknownKey.result.fit, unknownKey.result.reason], ["unclear", "invalid_response"]);
  assert.equal(unknownKey.usage.length, 1, "the paid answer is still recorded");

  const wrongKind = await assess(snapshots.leadfeeder, answer("direct", { buyerKeys: ["a4", "b2"], jobKeys: ["a4", "b3"], evidenceKeys: ["b3"] }));
  assert.deepEqual([wrongKind.result.fit, wrongKind.result.reason], ["unclear", "wrong_key_kind"]);

  const noBuyer = await assess(snapshots.noBuyer, answer("direct", { buyerKeys: ["a3"], jobKeys: ["a4", "b1"], evidenceKeys: ["b1"] }));
  assert.deepEqual([noBuyer.result.fit, noBuyer.result.reason], ["unclear", "no_buyer_witness"]);

  const noEvidence = await assess(snapshots.leadfeeder, answer("indirect", { buyerKeys: ["a3", "b2"], jobKeys: ["a4", "b3"] }));
  assert.deepEqual([noEvidence.result.fit, noEvidence.result.reason], ["unclear", "no_evidence"]);

  const duplicate = await assess(snapshots.leadfeeder, answer("direct", { buyerKeys: ["a3", "a3", "b2"], jobKeys: ["a4", "b3"], evidenceKeys: ["b3"] }));
  assert.equal(duplicate.result.reason, "invalid_response");

  for (const reply of ["not json", { ...answer("direct"), url: "https://x.example/" }, { ...answer("direct"), rank: 1 }, answer("probably")]) {
    const { result } = await assess(snapshots.leadfeeder, reply);
    assert.deepEqual([result.fit, result.reason], ["unclear", "invalid_response"]);
  }
  const modelUnclear = await assess(snapshots.leadfeeder, answer("unclear"));
  assert.deepEqual([modelUnclear.result.fit, modelUnclear.result.reason], ["unclear", "model_unclear"]);
});

test("an unchanged basis reuses the stored result; a new fact version calls again", async () => {
  const first = await assess(snapshots.leadfeeder, answer("direct", { buyerKeys: ["a3", "b2"], jobKeys: ["a4", "b3"], evidenceKeys: ["b3"] }));
  const repeat = await assess(snapshots.leadfeeder, new Error("must not be called"), { previous: first.result });
  assert.equal(repeat.client.calls.length, 0);
  assert.deepEqual(repeat.result, first.result);

  // A new version with the same content and dates elsewhere: no new call, witnesses point to the current version.
  const reissued = structuredClone(snapshots.leadfeeder);
  const jobFact = reissued.sections[0].facts.find((fact) => fact.predicate === "product.job");
  jobFact.versionId = "leadfeeder-v8";
  jobFact.effectiveFrom = "2026-12-20";
  const fresh = await evaluateFit({
    seller, candidate: reissued, job, region: "EU", previous: first.result,
    call: { client: fakeClient(new Error("must not be called")), settings, budget: createBudget(5), jobId: "job-fit-5", workspaceId: "ws-preview-1" },
  });
  assert.equal(fresh.fingerprint, first.result.fingerprint);
  assert.deepEqual(fresh.witnesses.job.map((ref) => ref.versionId), ["snitcher-v2", "leadfeeder-v8"]);

  const changed = structuredClone(snapshots.leadfeeder);
  changed.sections[0].facts[0].value = { type: "text", text: "Revenue teams at B2B companies" };
  changed.sections[0].facts[0].vendorWording = "Revenue teams at B2B companies";
  const again = await evaluateFit({
    seller, candidate: changed, job, region: "EU", previous: first.result,
    call: { client: fakeClient(answer("none", { evidenceKeys: ["b2"] })), settings, budget: createBudget(5), jobId: "job-fit-2", workspaceId: "ws-preview-1" },
  });
  assert.notEqual(again.fingerprint, first.result.fingerprint);
  assert.equal(again.fit, "none");
});

test("transport and configuration failures are not verdicts", async () => {
  await assert.rejects(assess(snapshots.leadfeeder, new Error("socket hang up")), (error) => error instanceof PairCallError && error.code === "transport_error");
  await assert.rejects(evaluateFit({
    seller, candidate: snapshots.leadfeeder, job,
    call: { client: fakeClient(answer("none")), settings: { ...settings, model: "" }, budget: createBudget(5), jobId: "j", workspaceId: "w" },
  }), (error) => error.code === "not_configured");
  assert.throws(() => buildFitInput({ seller, candidate: snapshots.leadfeeder, job: " " }), /buyer job/);
});
