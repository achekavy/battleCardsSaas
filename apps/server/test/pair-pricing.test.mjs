import assert from "node:assert/strict";
import test from "node:test";
import { annualAllowance, comparePairCost, parseVolume, planSideCost } from "../src/pair/pricing.mjs";
import { CalculationError, decimal, div, parseFormula, recalculate } from "../src/verify/calculation.mjs";

// Synthetic facts in ProfileSnapshot shape. Numbers follow the control table of
// the design: Snitcher-like seller in USD with a yearly pool, Leadfeeder-like
// competitor in EUR with a monthly allowance and a starting price.
let sequence = 0;
const fact = (predicate, subject, conditions, value) => ({ versionId: `v${++sequence}`, predicate, subject, conditions, value });
const money = (amount, currency, period, unit = "account") => ({ type: "money", amount, currency, unit, period });
const quantity = (amount, unit, period) => ({ type: "quantity", amount, unit, ...(period ? { period } : {}) });
const text = (value) => ({ type: "text", text: value });
const unitOf = (plan, meter) => fact("plan.unit", { plan, meter }, {}, text(`Each ${meter} counted once per month`));

// Tier scales in the canonical form of the profile (conditions.volume needs subject.meter).
const tier9 = "[0,9000]";
const tier12 = "(9000,12000]";
const seller = [
  fact("plan.price", { plan: "Scale", meter: "identified-company" }, { billing: "annual", currency: "USD", volume: tier9 }, money(199, "USD", "month")),
  fact("plan.limit", { plan: "Scale", meter: "identified-company" }, { volume: tier9 }, quantity(9000, "identified-company", "year")),
  fact("plan.price", { plan: "Scale", meter: "identified-company" }, { billing: "annual", currency: "USD", volume: tier12 }, money(249, "USD", "month")),
  fact("plan.limit", { plan: "Scale", meter: "identified-company" }, { volume: tier12 }, quantity(12000, "identified-company", "year")),
  fact("plan.price_basis", { plan: "Scale" }, {}, text("Fixed price per tier")),
  fact("plan.commitment", { plan: "Scale" }, {}, quantity(12, "month")),
  fact("plan.limit", { plan: "Starter", meter: "credit" }, {}, quantity(1200, "credit", "year")),
  fact("plan.price", { plan: "Starter" }, { billing: "annual", currency: "USD" }, money(49, "USD", "month")),
  unitOf("Scale", "identified-company"),
  unitOf("Starter", "credit"),
];
const competitor = [
  fact("plan.price", { plan: "Activate" }, { billing: "annual", currency: "EUR" }, money(369, "EUR", "month")),
  fact("plan.price", { plan: "Activate" }, { billing: "monthly", currency: "EUR" }, money(527, "EUR", "month")),
  fact("plan.limit", { plan: "Activate", meter: "identified-company" }, {}, quantity(1000, "identified-company", "month")),
  fact("plan.price_basis", { plan: "Activate" }, {}, text("Starting from")),
  fact("plan.commitment", { plan: "Activate" }, {}, quantity(12, "month")),
  fact("plan.price", { plan: "Enterprise" }, { billing: "annual" }, { type: "closed_price" }),
  unitOf("Activate", "identified-company"),
  fact("plan.limit", { plan: "Activate", meter: "credit" }, {}, quantity(200, "credit", "month")),
  unitOf("Activate", "credit"),
];
const factMap = (...lists) => new Map(lists.flat().map((entry) => [entry.versionId, entry]));
const months = (...values) => ({ unit: "identified-company", perMonth: values, uniform: false });
const uniform = (amount, unit = "identified-company") => ({ unit, perMonth: Array(12).fill(amount), uniform: true });
const monthlyUsage = (amount, unit = "identified-company") => ({ amount, unit, period: "month" });

function verified(result, facts, usage) {
  assert.equal(result.ok, true, JSON.stringify(result.limitation));
  recalculate(result.calculation, { facts, usage });
  return result.calculation.result;
}

test("volumes are parsed only when unambiguous", () => {
  assert.deepEqual(parseVolume("1000 identified-company/month"), uniform(1000));
  assert.deepEqual(parseVolume("12000 identified-company/year"), { unit: "identified-company", annual: 12000, perMonth: null, uniform: false });
  for (const bad of ["about 1000 companies", "1,000 identified-company/month", "1000/month", "1000 identified-company per month", ""]) {
    assert.equal(parseVolume(bad), null, bad);
  }
});

test("control table: 1 000 companies a month on both sides", () => {
  const usage = parseVolume("1000 identified-company/month");
  const a = planSideCost({ plan: "Scale", facts: seller, usage, billing: "annual" });
  // 12 000 a year does not fit Scale 9 000; the 12 000 tier at $249 a month applies.
  assert.deepEqual(verified(a, factMap(seller), monthlyUsage(1000)), { value: 2988, unit: "account", currency: "USD", period: "year" });
  assert.equal(a.calculation.formula, "rate * 12");
  assert.equal(a.calculation.inputs[0].value, 249);
  assert.ok(a.dependencies.includes(seller[3].versionId), "the chosen tier allowance is a dependency");
  // "Scale at $199 with 9 000 does not cover" is a premise too: if that tier grows, the choice changes.
  assert.ok(a.dependencies.includes(seller[0].versionId) && a.dependencies.includes(seller[1].versionId), "the rejected tier is a premise");
  assert.ok(a.dependencies.includes(seller[8].versionId), "the meter definition is a premise");

  const b = planSideCost({ plan: "Activate", facts: competitor, usage, billing: "annual" });
  assert.deepEqual(verified(b, factMap(competitor), monthlyUsage(1000)), { value: 4428, unit: "account", currency: "EUR", period: "year" });
  assert.deepEqual(b.assumptions, ["same_volume_each_month"]);
  assert.equal(b.basis, "from");

  const monthly = planSideCost({ plan: "Activate", facts: competitor, usage, billing: "monthly" });
  assert.equal(verified(monthly, factMap(competitor), monthlyUsage(1000)).value, 6324);
  assert.equal(monthly.calculation.inputs[0].value, 527);

  // Different currencies and a starting price: no difference, no savings.
  const pair = comparePairCost({ a, b });
  assert.deepEqual(pair.calculations.map(({ key }) => key), ["a-annual", "b-annual"]);
  assert.deepEqual(pair.limitations.map(({ code }) => code).sort(), ["currency_mismatch", "starting_price"]);
});

test("tier boundaries are inclusive and use the year total for a yearly pool", () => {
  const cost = (usage) => planSideCost({ plan: "Scale", facts: seller, usage, billing: "annual" });
  // 8 999, 9 000 and 9 001 companies a year.
  assert.equal(cost(months(749, ...Array(11).fill(750))).calculation.inputs[0].value, 199);
  assert.equal(cost(months(...Array(12).fill(750))).calculation.inputs[0].value, 199);
  assert.equal(cost(months(751, ...Array(11).fill(750))).calculation.inputs[0].value, 249);
  assert.equal(cost(months(12001 - 11 * 1000, ...Array(11).fill(1000))).limitation.code, "no_tier_covers");
  // A yearly figure is enough for a yearly pool.
  assert.equal(cost(parseVolume("9000 identified-company/year")).calculation.inputs[0].value, 199);
});

test("a monthly allowance is checked month by month, never as a yearly average", () => {
  const activate = (usage) => planSideCost({ plan: "Activate", facts: competitor, usage, billing: "annual" });
  // One peak month above 1 000 breaks the monthly allowance even with a lower year total.
  const peak = months(1500, ...Array(11).fill(900));
  assert.equal(activate(peak).limitation.code, "no_tier_covers");
  assert.equal(planSideCost({ plan: "Scale", facts: seller, usage: peak, billing: "annual" }).calculation.inputs[0].value, 249);
  // A yearly volume cannot be split into months for a monthly allowance.
  assert.equal(activate(parseVolume("12000 identified-company/year")).limitation.code, "distribution_unknown");
});

test("credits are not companies, a closed price is not zero", () => {
  const credits = planSideCost({ plan: "Starter", facts: seller, usage: uniform(1000), billing: "annual" });
  assert.equal(credits.limitation.code, "missing_limit");
  assert.equal(planSideCost({ plan: "Enterprise", facts: competitor, usage: uniform(1000), billing: "annual" }).limitation.code, "closed_price");
  assert.equal(planSideCost({ plan: "Scale", facts: seller, usage: uniform(1000), billing: "monthly" }).limitation.code, "missing_price");
  assert.equal(planSideCost({ plan: "Scale", facts: seller, usage: undefined, billing: "annual" }).limitation.code, "missing_volume");
});

test("fractional per-unit rate, monthly minimum and a required module", () => {
  const rate = fact("plan.price", { plan: "Pay" }, { billing: "annual", currency: "USD" }, money(0.05, "USD", "month", "credit"));
  const minimum = fact("plan.minimum", { plan: "Pay" }, {}, money(150, "USD", "month"));
  const module = fact("plan.fee", { plan: "Pay", module: "developer-api" }, {}, money(50, "USD", "month"));
  const setup = fact("plan.fee", { plan: "Pay", capability: "onboarding" }, {}, money(500, "USD", "one_time"));
  const closedModule = fact("plan.fee", { plan: "Pay", module: "platform" }, {}, { type: "closed_price" });
  const unit = unitOf("Pay", "credit");
  const facts = [rate, minimum, module, setup, closedModule, unit];
  const usage = uniform(2400, "credit");
  const map = factMap(facts);

  const noMinimum = planSideCost({ plan: "Pay", facts: [rate, unit], usage, billing: "annual" });
  assert.equal(verified(noMinimum, map, monthlyUsage(2400, "credit")).value, 1440);
  assert.equal(noMinimum.calculation.formula, "rate * usage * 12");

  const withMinimum = planSideCost({ plan: "Pay", facts: [rate, minimum, unit], usage, billing: "annual" });
  assert.equal(verified(withMinimum, map, monthlyUsage(2400, "credit")).value, 1800, "0.05 × 2 400 = 120 is below the $150 minimum");

  const aboveMinimum = planSideCost({ plan: "Pay", facts: [rate, minimum, unit], usage: uniform(4000, "credit"), billing: "annual" });
  assert.equal(verified(aboveMinimum, map, monthlyUsage(4000, "credit")).value, 2400);

  const required = planSideCost({ plan: "Pay", facts, usage, billing: "annual", requiredFees: [module.versionId, setup.versionId] });
  assert.equal(required.calculation.formula, "max(minimum, rate * usage) * 12 + fee1 * 12 + fee2");
  assert.equal(verified(required, map, monthlyUsage(2400, "credit")).value, 1800 + 600 + 500);
  assert.deepEqual(required.assumptions, ["same_volume_each_month", "one_time_fees_in_first_year"], "a one-time fee is in the first year only");

  assert.equal(planSideCost({ plan: "Pay", facts, usage, billing: "annual", requiredFees: [closedModule.versionId] }).limitation.code, "closed_fee");
  assert.equal(planSideCost({ plan: "Pay", facts, usage, billing: "annual", requiredFees: ["v-missing"] }).limitation.code, "missing_fee");
  assert.equal(planSideCost({ plan: "Pay", facts: [rate], usage: { unit: "credit", annual: 28800, perMonth: null }, billing: "annual" }).limitation.code, "distribution_unknown");
});

test("overage is charged only on proven monthly terms", () => {
  const base = fact("plan.price", { plan: "Grow" }, { billing: "annual", currency: "USD" }, money(100, "USD", "month"));
  const included = fact("plan.limit", { plan: "Grow", meter: "identified-company" }, {}, quantity(500, "identified-company", "month"));
  const extra = fact("plan.overage", { plan: "Grow", meter: "identified-company" }, {}, money(0.2, "USD", "month", "identified-company"));
  const facts = [base, included, extra, unitOf("Grow", "identified-company")];
  const result = planSideCost({ plan: "Grow", facts, usage: uniform(1000), billing: "annual" });
  assert.equal(result.calculation.formula, "(rate + max(0, usage - included) * overage) * 12");
  assert.equal(verified(result, factMap(facts), monthlyUsage(1000)).value, (100 + 500 * 0.2) * 12);
  assert.equal(planSideCost({ plan: "Grow", facts: [base, included, facts[3]], usage: uniform(1000), billing: "annual" }).limitation.code, "no_tier_covers");
});

test("unknown rounding blocks a number", () => {
  const rate = fact("plan.price", { plan: "Odd" }, { billing: "annual", currency: "USD" }, money(0.0333, "USD", "month", "credit"));
  assert.equal(planSideCost({ plan: "Odd", facts: [rate], usage: uniform(1001, "credit"), billing: "annual" }).limitation.code, "unknown_rounding");
  assert.throws(() => div(decimal(1000), decimal(3)), { code: "precision_loss" });
  assert.throws(() => div(decimal(1), decimal(0)), { code: "division_by_zero" });
});

// Two synthetic offers with the same currency, load, horizon and commitment.
function sameTerms({ bCurrency = "USD", bCommitment = 12, aFee, bLimit = 1000 } = {}) {
  const a = [
    fact("plan.price", { plan: "Team" }, { billing: "annual", currency: "USD" }, money(249, "USD", "month")),
    fact("plan.limit", { plan: "Team", meter: "identified-company" }, {}, quantity(1000, "identified-company", "month")),
    fact("plan.price_basis", { plan: "Team" }, {}, text("Fixed")),
    fact("plan.commitment", { plan: "Team" }, {}, quantity(12, "month")),
    ...(aFee ? [fact("plan.fee", { plan: "Team", module: "platform" }, {}, money(aFee, "USD", "month"))] : []),
    unitOf("Team", "identified-company"),
  ];
  const b = [
    fact("plan.price", { plan: "Pro" }, { billing: "annual", currency: bCurrency }, money(299, bCurrency, "month")),
    fact("plan.limit", { plan: "Pro", meter: "identified-company" }, {}, quantity(bLimit, "identified-company", "month")),
    fact("plan.price_basis", { plan: "Pro" }, {}, text("Flat rate")),
    fact("plan.commitment", { plan: "Pro" }, {}, quantity(bCommitment, "month")),
    unitOf("Pro", "identified-company"),
  ];
  return { a, b };
}

function compareTerms(terms, usage = uniform(1000), aFees = []) {
  return comparePairCost({
    a: planSideCost({ plan: "Team", facts: terms.a, usage, billing: "annual", requiredFees: aFees }),
    b: planSideCost({ plan: "Pro", facts: terms.b, usage, billing: "annual" }),
  });
}

test("positive control: a proven difference on identical terms", () => {
  const terms = sameTerms();
  const { calculations, limitations } = compareTerms(terms);
  assert.deepEqual(limitations, []);
  const difference = calculations.find(({ key }) => key === "annual-difference");
  assert.equal(difference.formula, "(a_rate * 12) - (b_rate * 12)");
  assert.deepEqual(difference.result, { value: -600, unit: "account", currency: "USD", period: "year" });
  assert.deepEqual(recalculate(difference, { facts: { a: factMap(terms.a), b: factMap(terms.b) }, usage: monthlyUsage(1000) }).currency, "USD");
});

test("changing only a fee, currency, threshold or term stops the old conclusion", () => {
  const terms = sameTerms();
  const old = compareTerms(terms).calculations.find(({ key }) => key === "annual-difference");

  // A required fee appears on A: the old difference no longer matches a fresh plan.
  const withFee = sameTerms({ aFee: 60 });
  const fresh = compareTerms(withFee, uniform(1000), [withFee.a[4].versionId]).calculations.find(({ key }) => key === "annual-difference");
  assert.equal(fresh.result.value, 120);
  assert.notEqual(fresh.result.value, old.result.value);

  // Another currency on B: no difference at all, and the old one fails recalculation.
  const euro = sameTerms({ bCurrency: "EUR" });
  assert.deepEqual(compareTerms(euro).limitations.map(({ code }) => code), ["currency_mismatch"]);
  const euroFacts = { a: factMap(terms.a), b: factMap(terms.b) };
  euroFacts.b.set(terms.b[0].versionId, { ...terms.b[0], value: money(299, "EUR", "month") });
  // Both sides must be read from their own product.
  assert.throws(() => recalculate(old, { facts: { a: factMap(terms.b), b: factMap(terms.a) }, usage: monthlyUsage(1000) }), { code: "unknown_basis" });
  assert.throws(() => recalculate(old, { facts: factMap(terms.a, terms.b), usage: monthlyUsage(1000) }), { code: "side_facts" });
  assert.throws(() => recalculate(old, { facts: euroFacts, usage: monthlyUsage(1000) }), { code: "currency_mismatch" });

  // A load above the threshold: B no longer fits, nothing to compare.
  const over = compareTerms(terms, uniform(1001));
  assert.ok(!over.calculations.some(({ key }) => key === "annual-difference"));
  assert.deepEqual(over.limitations.map(({ code }) => code).sort(), ["no_tier_covers", "no_tier_covers"]);

  // Only B's threshold drops below the load: no difference either.
  assert.deepEqual(compareTerms(sameTerms({ bLimit: 999 })).limitations.map(({ code }) => code), ["no_tier_covers"]);

  // An applicable discount on B is not applied by any template: no difference.
  const discounted = sameTerms();
  discounted.b.push(fact("plan.discount", { plan: "Pro" }, { billing: "annual" }, text("20% off for nonprofits")));
  const withDiscount = compareTerms(discounted);
  assert.deepEqual(withDiscount.limitations.map(({ code }) => code), ["discount_unknown"]);
  assert.ok(planSideCost({ plan: "Pro", facts: discounted.b, usage: uniform(1000), billing: "annual" }).dependencies.includes(discounted.b.at(-1).versionId));

  // A different contract term: no difference.
  assert.deepEqual(compareTerms(sameTerms({ bCommitment: 1 })).limitations.map(({ code }) => code), ["commitment_mismatch"]);
  // An unknown term: no difference either.
  const unknown = sameTerms();
  unknown.b = unknown.b.filter(({ predicate }) => predicate !== "plan.commitment");
  assert.ok(compareTerms(unknown).limitations.some(({ code }) => code === "commitment_unknown"));
});

test("recalculation rejects substituted inputs, formulas and results", () => {
  const usage = uniform(1000);
  const a = planSideCost({ plan: "Scale", facts: seller, usage, billing: "annual" });
  const context = { facts: factMap(seller), usage: monthlyUsage(1000) };
  const tampered = (change) => {
    const copy = structuredClone(a.calculation);
    change(copy);
    return copy;
  };
  const rejects = (calculation, code) => assert.throws(() => recalculate(calculation, context), (error) => {
    assert.ok(error instanceof CalculationError);
    assert.equal(error.code, code);
    return true;
  });

  rejects(tampered((c) => { c.inputs[0].value = 199; }), "input_value");
  rejects(tampered((c) => { c.inputs[0].claimVersionId = seller[0].versionId; }), "input_value");
  rejects(tampered((c) => { c.inputs[0].claimVersionId = competitor[0].versionId; c.inputs[0].value = 369; c.result.currency = "EUR"; c.result.value = 4428; }), "unknown_basis");
  rejects(tampered((c) => { c.inputs[0].claimVersionId = "v-unknown"; }), "unknown_basis");
  rejects(tampered((c) => { delete c.inputs[0].claimVersionId; c.inputs[0].contextField = "volume"; }), "input_source");
  rejects(tampered((c) => { c.inputs[0].contextField = "volume"; }), "input_source");
  rejects(tampered((c) => { c.result.value = 2987; }), "result_value");
  rejects(tampered((c) => { c.result.period = "month"; }), "result_dimension");
  rejects(tampered((c) => { c.formula = "rate * 13"; }), "formula_not_allowed");
  rejects(tampered((c) => { c.formula = "rate * 12 * 0.9"; }), "formula_not_allowed");
  rejects(tampered((c) => { c.formula = "rate"; c.result.value = 249; }), "period_mismatch");
  rejects(tampered((c) => { c.formula = "process.exit(1)"; }), "bad_formula");
  rejects(tampered((c) => { c.formula = "rate * 12 + fee1"; }), "unknown_input");
  rejects(tampered((c) => { c.inputs.push({ ...c.inputs[0] }); }), "duplicate_input");
  rejects(tampered((c) => { c.inputs.push({ name: "bonus", claimVersionId: seller[2].versionId, value: 249 }); }), "unknown_input");
  assert.throws(() => parseFormula("rate ** 12"), { code: "bad_formula" });
  assert.throws(() => parseFormula("max(rate)"), { code: "bad_formula" });
});

test("flat amounts are per account; minimums, allowances and fees must belong to the offer", () => {
  const price = fact("plan.price", { plan: "Team" }, { billing: "annual", currency: "USD" }, money(100, "USD", "month"));
  const limit = fact("plan.limit", { plan: "Team", meter: "identified-company" }, {}, quantity(1000, "identified-company", "month"));
  const unit = unitOf("Team", "identified-company");
  const cost = (extra, requiredFees = []) => planSideCost({ plan: "Team", facts: [price, limit, unit, ...extra], usage: uniform(500), billing: "annual", requiredFees });
  const code = (extra, requiredFees) => cost(extra, requiredFees).limitation?.code;

  assert.equal(cost([]).calculation.result.value, 1200);
  // $30 per seat is not $30 per account: the seat count is unknown.
  const perSeat = fact("plan.price", { plan: "Seats" }, { billing: "annual", currency: "USD" }, money(30, "USD", "month", "seat"));
  const seatLimit = fact("plan.limit", { plan: "Seats", meter: "identified-company" }, {}, quantity(1000, "identified-company", "month"));
  assert.equal(planSideCost({ plan: "Seats", facts: [perSeat, seatLimit, unitOf("Seats", "identified-company")], usage: uniform(500), billing: "annual" }).limitation.code, "unit_mismatch");

  // A minimum of any kind is not ignored.
  assert.equal(code([fact("plan.minimum", { plan: "Team" }, {}, quantity(5, "seat"))]), "minimum_terms");
  assert.equal(code([fact("plan.minimum", { plan: "Team" }, {}, money(300, "USD", "month"))]), "minimum_terms");
  assert.equal(code([fact("plan.minimum", { plan: "Team" }, { billing: "monthly" }, money(300, "USD", "month"))]), undefined, "a minimum of another billing does not apply");

  // A required fee must be of this plan and billing and per account.
  const fee = (subject, conditions, value) => fact("plan.fee", { plan: "Team", capability: "onboarding", ...subject }, conditions, value);
  const other = fee({ plan: "Enterprise" }, {}, money(900, "USD", "one_time"));
  const monthlyOnly = fee({}, { billing: "monthly" }, money(20, "USD", "month"));
  const perSeatFee = fee({}, {}, money(5, "USD", "month", "seat"));
  const euroFee = fee({}, {}, money(5, "EUR", "month"));
  for (const [entry, expected] of [[other, "fee_terms"], [monthlyOnly, "fee_terms"], [perSeatFee, "fee_terms"], [euroFee, "currency_mismatch"]]) {
    assert.equal(code([entry], [entry.versionId]), expected);
  }

  // A per-unit rate with an included allowance or cap in the same unit is not plain rate × usage.
  const rate = fact("plan.price", { plan: "Pay" }, { billing: "annual", currency: "USD" }, money(0.05, "USD", "month", "credit"));
  const payUnit = unitOf("Pay", "credit");
  const pay = (extra) => planSideCost({ plan: "Pay", facts: [rate, payUnit, ...extra], usage: uniform(2400, "credit"), billing: "annual" }).limitation?.code;
  assert.equal(pay([fact("plan.limit", { plan: "Pay", meter: "credit" }, {}, quantity(2000, "credit", "month"))]), "limit_terms");
  assert.equal(pay([fact("plan.minimum", { plan: "Pay" }, {}, quantity(5000, "credit", "month"))]), "minimum_terms");
  assert.equal(pay([fact("plan.minimum", { plan: "Pay" }, {}, text("Minimum annual commitment of $5,000"))]), "minimum_terms");

  // Without a definition of what is counted there is no metered figure.
  assert.equal(planSideCost({ plan: "Team", facts: [price, limit], usage: uniform(500), billing: "annual" }).limitation.code, "unit_definition_missing");
  assert.equal(planSideCost({ plan: "Pay", facts: [rate], usage: uniform(2400, "credit"), billing: "annual" }).limitation.code, "unit_definition_missing");
});

test("tiers with monthly and yearly allowances are not ordered by amount", () => {
  const tiers = [
    fact("plan.price", { plan: "T", meter: "identified-company" }, { billing: "annual", volume: "1000" }, money(300, "USD", "month")),
    fact("plan.limit", { plan: "T", meter: "identified-company" }, { volume: "1000" }, quantity(1000, "identified-company", "month")),
    fact("plan.price", { plan: "T", meter: "identified-company" }, { billing: "annual", volume: "10000" }, money(250, "USD", "month")),
    fact("plan.limit", { plan: "T", meter: "identified-company" }, { volume: "10000" }, quantity(10000, "identified-company", "year")),
    unitOf("T", "identified-company"),
  ];
  assert.equal(planSideCost({ plan: "T", facts: tiers, usage: uniform(800), billing: "annual" }).limitation.code, "ambiguous_tier");
});

test("a difference needs the same load on both sides", () => {
  const terms = sameTerms();
  const pair = comparePairCost({
    a: planSideCost({ plan: "Team", facts: terms.a, usage: uniform(900), billing: "annual" }),
    b: planSideCost({ plan: "Pro", facts: terms.b, usage: uniform(1000), billing: "annual" }),
  });
  assert.deepEqual(pair.limitations.map(({ code }) => code), ["load_mismatch"]);
  assert.ok(!pair.calculations.some(({ key }) => key === "annual-difference"));
});

test("control table: 1 200 credits a year against 200 × 12 = 2 400, never compared", () => {
  const starter = annualAllowance({ plan: "Starter", facts: seller, meter: "credit" });
  assert.equal(starter.calculation, null, "a yearly figure is cited from its source");
  assert.deepEqual(starter.value, { value: 1200, unit: "credit", period: "year" });
  assert.ok(starter.dependencies.includes(seller[6].versionId));

  const activate = annualAllowance({ plan: "Activate", facts: competitor, meter: "credit" });
  assert.equal(activate.calculation.formula, "included * 12");
  assert.deepEqual(recalculate(activate.calculation, { facts: factMap(competitor) }), { value: decimal(2400), unit: "credit" });
  assert.deepEqual(activate.assumptions, ["monthly_allowance_each_month"], "2 400 is not a yearly pool");
  assert.equal(annualAllowance({ plan: "Activate", facts: competitor, meter: "identified-company" }).calculation.result.value, 12000);
  assert.equal(annualAllowance({ plan: "Scale", facts: seller, meter: "identified-company" }).limitation.code, "ambiguous_tier");

  // There is no difference of allowances, and money is never read as an allowance.
  const map = factMap(competitor);
  assert.throws(() => recalculate({ ...activate.calculation, formula: "(a_included * 12) - (b_included * 12)" }, { facts: { a: map, b: map } }), { code: "formula_not_allowed" });
  const asMoney = structuredClone(activate.calculation);
  asMoney.inputs[0] = { name: "included", claimVersionId: competitor[0].versionId, value: 369 };
  assert.throws(() => recalculate(asMoney, { facts: map }), { code: "unit_mismatch" });
  assert.throws(() => recalculate({ ...activate.calculation, result: { value: 2400, unit: "identified-company", period: "year" } }, { facts: map }), { code: "result_dimension" });
});

test("recalculation reads every input of a side from one plan, billing and tier, flat amounts per account", () => {
  const usage = monthlyUsage(1000);
  const grow = [
    fact("plan.price", { plan: "Grow" }, { billing: "annual" }, money(100, "USD", "month")),
    fact("plan.limit", { plan: "Other", meter: "identified-company" }, {}, quantity(900, "identified-company", "month")),
    fact("plan.overage", { plan: "Grow", meter: "identified-company" }, {}, money(0.2, "USD", "month", "identified-company")),
    fact("plan.price", { plan: "Grow" }, { billing: "monthly" }, money(100, "USD", "month")),
    fact("plan.price", { plan: "Seats" }, { billing: "annual" }, money(30, "USD", "month", "seat")),
  ];
  const map = factMap(grow);
  const overage = (rateId, includedId) => ({
    key: "annual",
    formula: "(rate + max(0, usage - included) * overage) * 12",
    inputs: [
      { name: "rate", claimVersionId: rateId, value: 100 },
      { name: "usage", contextField: "volume", value: 1000 },
      { name: "included", claimVersionId: includedId, value: 900 },
      { name: "overage", claimVersionId: grow[2].versionId, value: 0.2 },
    ],
    result: { value: 1440, unit: "account", currency: "USD", period: "year" },
  });
  assert.throws(() => recalculate(overage(grow[0].versionId, grow[1].versionId), { facts: map, usage }), { code: "mixed_terms" });
  // Tier scale of Scale: the $199 rate and the 12 000 allowance are different tiers.
  const mixedTier = {
    key: "annual",
    formula: "(rate + max(0, usage - included) * overage) * 12",
    inputs: [
      { name: "rate", claimVersionId: seller[0].versionId, value: 199 },
      { name: "usage", contextField: "volume", value: 1000 },
      { name: "included", claimVersionId: seller[3].versionId, value: 12000 },
      { name: "overage", claimVersionId: "v-none", value: 1 },
    ],
    result: { value: 2388, unit: "account", currency: "USD", period: "year" },
  };
  assert.throws(() => recalculate(mixedTier, { facts: factMap(seller), usage }), { code: "mixed_terms" });
  const fee = {
    key: "annual",
    formula: "rate * 12 + fee1 * 12",
    inputs: [{ name: "rate", claimVersionId: grow[0].versionId, value: 100 }, { name: "fee1", claimVersionId: grow[3].versionId, value: 100 }],
    result: { value: 2400, unit: "account", currency: "USD", period: "year" },
  };
  assert.throws(() => recalculate(fee, { facts: map, usage }), { code: "mixed_terms" }, "annual and monthly billing in one total");
  const seat = { key: "annual", formula: "rate * 12", inputs: [{ name: "rate", claimVersionId: grow[4].versionId, value: 30 }], result: { value: 360, unit: "account", currency: "USD", period: "year" } };
  assert.throws(() => recalculate(seat, { facts: map }), { code: "unit_mismatch" });
});
