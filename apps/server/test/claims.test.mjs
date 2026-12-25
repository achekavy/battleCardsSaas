import assert from "node:assert/strict";
import test from "node:test";
import { withTransaction } from "../src/db/pool.mjs";
import { seedCatalogTerms } from "../src/db/terms.mjs";
import { prepareEvidence, recordEvidence } from "../src/intake/evidence.mjs";
import { checkObservations, ensureClaim, insertObservation } from "../src/intake/observations.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const readAt = "2026-03-01T10:00:00Z";
const pricing = "https://northstar.example.com/pricing";
const integrations = "https://northstar.example.com/integrations";
const support = "https://northstar.example.com/support";

// Synthetic vendor pages. Each quote below appears verbatim in one of them.
const pages = {
  [pricing]: [
    "Starter costs $49 per seat per month, billed annually.",
    "Pro costs $99 per seat per month, billed annually.",
    "In the EU, Starter costs €45 per seat per month, billed annually.",
    "Starter: from $29 per seat per month.",
    "Starter includes onboarding.",
    "Enterprise pricing is available on request.",
    "Team pricing is available on request. Contact us.",
    "Basic costs $19 per seat per month or $190 per seat per year.",
    "US Basic costs $19 per seat per month.",
    "Team: $39+ per seat per month.",
    "Pro includes automatic PDF export.",
  ].join("\n"),
  [integrations]: [
    "You can push contacts to HubSpot automatically.",
    "You can send contacts to HubSpot automatically.",
    "Syncs companies with HubSpot.",
    "Salesforce integration is not available on Starter.",
    "You can create deals in Pipedrive automatically.",
    "HubSpot integration isn't available on Basic.",
    "Basic doesn't support Salesforce.",
    "HubSpot integration is not yet available on Team.",
    "Salesforce integration will be available on Team soon.",
    "Team includes the HubSpot integration (beta).",
  ].join("\n"),
  [support]: "We aim to respond to chat within 4 hours.",
};
const quotes = {
  starter: [pricing, "Starter costs $49 per seat per month, billed annually."],
  pro: [pricing, "Pro costs $99 per seat per month, billed annually."],
  eu: [pricing, "In the EU, Starter costs €45 per seat per month, billed annually."],
  from: [pricing, "Starter: from $29 per seat per month."],
  onboarding: [pricing, "Starter includes onboarding."],
  closed: [pricing, "Enterprise pricing is available on request."],
  push: [integrations, "You can push contacts to HubSpot automatically."],
  send: [integrations, "You can send contacts to HubSpot automatically."],
  sync: [integrations, "Syncs companies with HubSpot."],
  noSalesforce: [integrations, "Salesforce integration is not available on Starter."],
  pipedrive: [integrations, "You can create deals in Pipedrive automatically."],
  aim: [support, "We aim to respond to chat within 4 hours."],
  contactUs: [pricing, "Team pricing is available on request. Contact us."],
  twoPeriods: [pricing, "Basic costs $19 per seat per month or $190 per seat per year."],
  usBasic: [pricing, "US Basic costs $19 per seat per month."],
  plus: [pricing, "Team: $39+ per seat per month."],
  pdfPro: [pricing, "Pro includes automatic PDF export."],
  isnt: [integrations, "HubSpot integration isn't available on Basic."],
  doesnt: [integrations, "Basic doesn't support Salesforce."],
  notYet: [integrations, "HubSpot integration is not yet available on Team."],
  willBe: [integrations, "Salesforce integration will be available on Team soon."],
  beta: [integrations, "Team includes the HubSpot integration (beta)."],
};

const price = (key, plan, amount, extra = {}) => ({
  key: `obs-${key}`, section: 2, predicate: "plan.price", subject: { plan, meter: "seat" },
  conditions: { billing: "annual", currency: "USD" },
  value: { type: "money", amount, currency: "USD", unit: "seat", period: "month" },
  vendorWording: quotes[key]?.[1] ?? "", kind: "rule", evidenceKeys: [key], ...extra,
});
const action = (key, name, extra = {}) => ({
  key: `obs-${key}-${name}`, section: 4, predicate: "integration.action",
  subject: { system: "HubSpot", object: "contacts", action: name, mode: "automatically" }, conditions: {},
  value: { type: "availability", state: "yes" }, vendorWording: quotes[key][1], kind: "rule",
  evidenceKeys: [key], ...extra,
});

let run = 0;
async function intake(writer, observations, { scope = ["2", "4", "7"], claimIds } = {}) {
  run += 1;
  const urls = Object.keys(pages);
  const attempts = urls.map((url, index) => ({
    key: `read-${index}`, url, scope, outcome: "read", startedAt: "2026-03-01T09:59:00Z", finishedAt: "2026-03-01T10:01:00Z",
  }));
  const evidence = Object.entries(quotes).map(([key, [url, quote]]) => ({
    key, url, quote, authorType: "vendor", materialType: url === pricing ? "pricing" : "docs",
    attemptKey: attempts[urls.indexOf(url)].key,
  }));
  const batch = {
    batchId: `batch-${run}`, taskId: `task-${run}`, runId: `run-${run}`, collector: "checklist@1", productId: "p1",
    pages: urls.map((url) => ({ url, readAt, text: pages[url] })), attempts, evidence,
    claims: observations, events: [], gaps: [], mentions: [],
  };
  const collectorRun = { id: batch.runId, batch_id: batch.batchId, collector: "checklist@1", task: { taskId: batch.taskId, productId: "p1", mode: "research" } };
  const prepared = await prepareEvidence(batch, collectorRun, {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }], vendorHosts: ["northstar.example.com"],
  });
  return withTransaction(writer, async (tx) => {
    const recorded = await recordEvidence(tx, prepared);
    assert.deepEqual(recorded.rejected, []);
    const result = await checkObservations(tx, "p1", observations.map((item) => ({
      ...item, ...(claimIds?.[item.key] && { claimId: claimIds[item.key] }),
    })), recorded);
    return result;
  });
}

const reasons = (result) => Object.fromEntries(result.rejected.map(({ key, reason }) => [key, reason]));
const keyOf = (result, key) => result.accepted.find((item) => item.key === key)?.claim.identityKey;

test("claim observations are checked against their quotes before any version", async (t) => {
  const { pools } = await startTestPostgres(t);
  const writer = pools.kb_writer;
  await seedCatalogTerms(writer);
  await writer.query(`
    INSERT INTO kb.vendor (id, name, main_domain) VALUES ('v1', 'Northstar', 'northstar.example.com');
    INSERT INTO kb.product (id, vendor_id, name) VALUES ('p1', 'v1', 'Northstar CRM'), ('p2', 'v1', 'Other');
  `);

  await t.test("a supported price and an explicit exclusion pass", async () => {
    const result = await intake(writer, [
      price("starter", "Starter", 49),
      {
        key: "obs-no-sf", section: 4, predicate: "integration.connection", subject: { system: "Salesforce", plan: "Starter" },
        conditions: {}, value: { type: "availability", state: "excluded" },
        vendorWording: "Salesforce integration is not available on Starter.", kind: "rule", evidenceKeys: ["noSalesforce"],
      },
      {
        key: "obs-closed", section: 2, predicate: "plan.price", subject: { plan: "Enterprise" }, conditions: {},
        value: { type: "closed_price" }, vendorWording: "Enterprise pricing is available on request.", kind: "rule",
        evidenceKeys: ["closed"],
      },
    ]);
    assert.deepEqual(result.rejected, []);
    const starter = result.accepted[0];
    assert.equal(starter.claim.predicate, "plan.price");
    assert.deepEqual(starter.claim.conditions, { billing: "annual", currency: "USD" });
    assert.deepEqual(starter.observations.map(({ value, observedAt, kind }) => [value, new Date(observedAt).toISOString(), kind]), [
      [{ type: "money", amount: 49, currency: "USD", unit: "seat", period: "month" }, "2026-03-01T10:00:00.000Z", "rule"],
    ]);
    // Plans named in supported claims are registered for this product only.
    const { rows } = await writer.query("SELECT product_id, name FROM kb.plan ORDER BY name");
    assert.deepEqual(rows, [
      { product_id: "p1", name: "Enterprise" }, { product_id: "p1", name: "Starter" },
    ]);
    assert.equal(result.accepted[1].claim.subject.system, "salesforce");
    // Nothing was written about claims or observations yet.
    assert.equal((await writer.query("SELECT count(*)::int AS n FROM kb.claim")).rows[0].n, 0);
  });

  await t.test("one action under two vendor names is one claim; other plans, regions and units are not", async () => {
    const result = await intake(writer, [
      action("push", "Push to"), action("send", "send to"),
      price("starter", "Starter", 49), price("pro", "Pro", 99),
      {
        ...price("eu", "Starter", 45), conditions: { billing: "annual", currency: "EUR", region: "EU" },
        value: { type: "money", amount: 45, currency: "EUR", unit: "seat", period: "month" },
      },
      { ...price("starter", "Starter", 49), key: "obs-user", subject: { plan: "Starter", meter: "user" } },
    ]);
    assert.equal(keyOf(result, "obs-push-Push to"), keyOf(result, "obs-send-send to"));
    assert.equal(result.accepted.find(({ key }) => key === "obs-push-Push to").claim.subject.action, "send-to");
    const prices = ["obs-starter", "obs-pro", "obs-eu"].map((key) => keyOf(result, key));
    assert.equal(new Set(prices).size, 3);
    // "user" is not in the quote, so a different unit is refused rather than merged.
    assert.equal(reasons(result)["obs-user"], "unit_not_supported");
  });

  await t.test("unsupported details are refused", async () => {
    const result = await intake(writer, [
      { ...price("starter", "Starter", 59), key: "invented" },
      { ...price("starter", "Pro", 49), key: "wrong-plan" },
      { ...price("from", "Starter", 29), key: "from-bound", conditions: { currency: "USD" }, vendorWording: "Starter: $29 per seat per month." },
      {
        key: "discount", section: 2, predicate: "plan.discount", subject: { plan: "Starter" }, conditions: {},
        value: { type: "text", text: "Onboarding included" }, vendorWording: "Starter includes onboarding.", kind: "rule",
        evidenceKeys: ["onboarding"],
      },
      {
        key: "sla", section: 7, predicate: "support.sla", subject: { channel: "chat" }, conditions: {},
        value: { type: "quantity", amount: 4, unit: "hour" }, vendorWording: "We aim to respond to chat within 4 hours.",
        kind: "rule", evidenceKeys: ["aim"],
      },
      { ...action("sync", "Create in"), key: "sync-as-create", subject: { system: "HubSpot", object: "company", action: "Create in" } },
      { ...price("starter", "Starter", 49), key: "no-evidence", evidenceKeys: ["missing"] },
      { ...price("starter", "Starter", 49), key: "wrong-section", section: 3 },
      { ...price("starter", "Starter", 49), key: "eu-region", conditions: { billing: "annual", currency: "USD", region: "EU" } },
    ]);
    assert.deepEqual(reasons(result), {
      invented: "amount_or_currency_not_supported",
      "wrong-plan": "plan_not_supported",
      "from-bound": "missing_price_bound",
      discount: "discount_not_supported",
      sla: "aspiration_not_rule",
      "sync-as-create": "action_not_supported",
      "no-evidence": "missing_evidence",
      "wrong-section": "unknown_predicate",
      "eu-region": "region_not_supported",
    });
    assert.equal(result.accepted.length, 0);
    const { rows } = await writer.query("SELECT name FROM kb.plan WHERE product_id = 'p1' ORDER BY name");
    assert.deepEqual(rows.map(({ name }) => name), ["Enterprise", "Pro", "Starter"]);
  });

  await t.test("negations, announcements, omitted plans and regions, and a distant period are refused", async () => {
    // Expected outcomes follow the design: negation and announcements never give "yes",
    // a condition is not carried to other plans or regions, and the rate keeps its own period.
    const connection = (key, evidence, plan, system, state, extra = {}) => ({
      key, section: 4, predicate: "integration.connection", subject: { plan, system }, conditions: {},
      value: { type: "availability", state }, vendorWording: quotes[evidence][1], kind: "rule", evidenceKeys: [evidence], ...extra,
    });
    const basic = (key, evidence, amount, period, extra = {}) => ({
      key, section: 2, predicate: "plan.price", subject: { plan: "Basic", meter: "seat" }, conditions: { currency: "USD" },
      value: { type: "money", amount, currency: "USD", unit: "seat", period }, vendorWording: quotes[evidence][1], kind: "rule",
      evidenceKeys: [evidence], ...extra,
    });
    const pdf = (key, subject) => ({
      key, section: 3, predicate: "feature.action", subject: { capability: "PDF export", action: "export", mode: "automatic", ...subject },
      conditions: {}, value: { type: "availability", state: "yes" }, vendorWording: quotes.pdfPro[1], kind: "rule", evidenceKeys: ["pdfPro"],
    });
    const result = await intake(writer, [
      connection("isnt-yes", "isnt", "Basic", "HubSpot", "yes"),
      connection("isnt-excluded", "isnt", "Basic", "HubSpot", "excluded"),
      connection("doesnt-yes", "doesnt", "Basic", "Salesforce", "yes"),
      connection("doesnt-excluded", "doesnt", "Basic", "Salesforce", "excluded"),
      connection("not-yet-yes", "notYet", "Team", "HubSpot", "yes"),
      connection("will-be-yes", "willBe", "Team", "Salesforce", "yes"),
      connection("beta-yes", "beta", "Team", "HubSpot", "yes"),
      connection("beta-conditional", "beta", "Team", "HubSpot", "conditional", { value: { type: "availability", state: "conditional", condition: "beta" } }),
      basic("yearly-as-monthly", "twoPeriods", 190, "month"),
      basic("yearly", "twoPeriods", 190, "year"),
      basic("monthly", "twoPeriods", 19, "month"),
      basic("us-without-region", "usBasic", 19, "month"),
      basic("us-with-region", "usBasic", 19, "month", { conditions: { currency: "USD", region: "US" } }),
      {
        key: "contact-us", section: 2, predicate: "plan.price", subject: { plan: "Team" }, conditions: { region: "us" },
        value: { type: "closed_price" }, vendorWording: quotes.contactUs[1], kind: "rule", evidenceKeys: ["contactUs"],
      },
      { ...basic("plus", "plus", 39, "month"), subject: { plan: "Team", meter: "seat" }, vendorWording: "Team: $39 per seat per month." },
      pdf("pdf-without-plan", {}),
      pdf("pdf-on-pro", { plan: "Pro" }),
    ], { scope: ["2", "3", "4"] });
    assert.deepEqual(reasons(result), {
      "isnt-yes": "availability_not_supported",
      "doesnt-yes": "availability_not_supported",
      "not-yet-yes": "availability_not_supported",
      "will-be-yes": "announcement_not_availability",
      "beta-yes": "announcement_not_availability",
      "yearly-as-monthly": "period_not_supported",
      "us-without-region": "missing_region_condition",
      "contact-us": "region_not_supported",
      plus: "missing_price_bound",
      "pdf-without-plan": "missing_plan",
    });
    assert.deepEqual(result.accepted.map(({ key }) => key).sort(), [
      "beta-conditional", "doesnt-excluded", "isnt-excluded", "monthly", "pdf-on-pro", "us-with-region", "yearly",
    ]);
  });

  await t.test("an attempt scoped to prices cannot support an integration", async () => {
    const result = await intake(writer, [action("push", "Push to")], { scope: ["2"] });
    assert.deepEqual(reasons(result), { "obs-push-Push to": "out_of_scope" });
  });

  await t.test("a claimId must name the same claim of the same product", async () => {
    const first = await intake(writer, [price("starter", "Starter", 49)]);
    const claimId = await withTransaction(writer, (tx) => ensureClaim(tx, first.accepted[0].claim));
    await writer.query(`
      INSERT INTO kb.claim (id, product_id, section, predicate, subject, conditions, identity_key)
      VALUES ('foreign', 'p2', 2, 'plan.price', '{}', '{}', 'foreign-key')
    `);
    const result = await intake(writer, [
      { ...price("starter", "Starter", 49), key: "same" },
      { ...price("starter", "Starter", 49), key: "foreign" },
      { ...price("pro", "Pro", 99), key: "other-claim" },
      { ...price("starter", "Starter", 49), key: "unknown" },
    ], { claimIds: { same: claimId, foreign: "foreign", "other-claim": claimId, unknown: "nope" } });
    assert.deepEqual(reasons(result), {
      foreign: "claim_id_mismatch", "other-claim": "claim_id_mismatch", unknown: "claim_id_mismatch",
    });
    assert.deepEqual(result.accepted.map(({ key }) => key), ["same"]);
  });

  await t.test("a new system is added to the dictionary only after its quote supports it", async () => {
    const before = (await writer.query("SELECT count(*)::int AS n FROM kb.term")).rows[0].n;
    const refused = await intake(writer, [{
      ...action("push", "Push to"), key: "unsupported-new", subject: { system: "Zoho", object: "contacts", action: "Push to" },
    }]);
    assert.equal(reasons(refused)["unsupported-new"], "subject_not_supported");
    assert.equal((await writer.query("SELECT count(*)::int AS n FROM kb.term")).rows[0].n, before);

    const accepted = await intake(writer, [{
      key: "pipedrive", section: 4, predicate: "integration.action",
      subject: { system: "Pipedrive", object: "deals", action: "Create in", mode: "automatic" }, conditions: {},
      value: { type: "availability", state: "yes" }, vendorWording: "You can create deals in Pipedrive automatically.",
      kind: "rule", evidenceKeys: ["pipedrive"],
    }]);
    assert.deepEqual(accepted.rejected, []);
    assert.equal(accepted.accepted[0].claim.subject.system, "pipedrive");
    const { rows } = await writer.query("SELECT key, label FROM kb.term WHERE kind = 'system' AND key = 'pipedrive'");
    assert.deepEqual(rows, [{ key: "pipedrive", label: "Pipedrive" }]);
  });

  await t.test("an observation row is written once with its version", async () => {
    const result = await intake(writer, [price("pro", "Pro", 99)]);
    const [{ claim, observations: [row] }] = result.accepted;
    await withTransaction(writer, async (tx) => {
      const claimId = await ensureClaim(tx, claim);
      assert.equal(await ensureClaim(tx, claim), claimId);
      assert.equal(await insertObservation(tx, claimId, row, null), true);
      assert.equal(await insertObservation(tx, claimId, row, null), false);
    });
  });
});
