import { add, compare, decimal, decimalPlaces, max, mul, sideFormula, sub, toNumber } from "../verify/calculation.mjs";

// Price scenario for one side of a pair: choose the applicable tier for the
// buyer's load, build a Calculation from fixed templates, or name the exact
// limitation. Inputs are verified profile facts; nothing is read from sites,
// no currency is converted and an unknown amount is never treated as zero.

const ZERO = decimal(0);
const TWELVE = decimal(12);

// "1000 identified-company/month" → uniform monthly load; "12000 identified-company/year" → annual pool only.
export function parseVolume(text) {
  const match = /^\s*(\d+(?:\.\d+)?)\s+([a-z0-9]+(?:-[a-z0-9]+)*)\s*\/\s*(month|year)\s*$/.exec(String(text ?? ""));
  if (!match) return null;
  const amount = Number(match[1]);
  if (match[3] === "month") return { unit: match[2], perMonth: Array(12).fill(amount), uniform: true };
  return { unit: match[2], annual: amount, perMonth: null, uniform: false };
}

const limitation = (code, detail = {}) => ({ ok: false, limitation: { code, ...detail } });
const sameTier = (a, b) => (a.conditions?.volume ?? null) === (b.conditions?.volume ?? null);
const forPlan = (facts, predicate, plan) => facts.filter((fact) => fact.predicate === predicate && fact.subject?.plan === plan);

function annualLoad(usage) {
  return usage.perMonth ? usage.perMonth.map(decimal).reduce(add, ZERO) : decimal(usage.annual);
}

// Does the load fit the included amount? Annual pools compare the year total;
// monthly limits compare every month and never use an average of a yearly figure.
function fits(usage, limit) {
  const included = decimal(limit.value.amount);
  if (limit.value.period === "year") return { fits: compare(annualLoad(usage), included) <= 0 };
  if (limit.value.period === "month") {
    if (!usage.perMonth) return { unknown: "distribution_unknown" };
    return { fits: usage.perMonth.every((month) => compare(decimal(month), included) <= 0) };
  }
  return { unknown: "limit_period" };
}

function priceBasis(facts, plan) {
  const texts = forPlan(facts, "plan.price_basis", plan).filter((fact) => fact.value?.type === "text");
  if (texts.length !== 1) return { basis: "unknown", fact: texts[0] };
  const text = texts[0].value.text.toLowerCase();
  if (/\b(from|starting)\b/.test(text)) return { basis: "from", fact: texts[0] };
  if (/\b(fixed|flat)\b/.test(text)) return { basis: "fixed", fact: texts[0] };
  return { basis: "unknown", fact: texts[0] };
}

function commitmentMonths(facts, plan) {
  const found = forPlan(facts, "plan.commitment", plan).filter((fact) => fact.value?.type === "quantity");
  if (found.length !== 1) return { months: null, fact: found[0] };
  const { amount, unit } = found[0].value;
  const months = unit === "month" ? decimal(amount) : unit === "year" ? mul(decimal(amount), TWELVE) : null;
  return { months, fact: found[0] };
}

export function planSideCost({ plan, facts, usage, billing, requiredFees = [] }) {
  if (!usage?.unit) return limitation("missing_volume");
  const prices = forPlan(facts, "plan.price", plan).filter((fact) => fact.conditions?.billing === billing);
  if (prices.length === 0) return limitation("missing_price", { plan, billing });
  if (prices.some((fact) => fact.value?.type === "closed_price")) return limitation("closed_price", { plan });
  if (prices.some((fact) => fact.value?.type !== "money")) return limitation("missing_price", { plan, billing });

  const dependencies = [];
  const inputs = [];
  const assumptions = [];
  let kind;
  let total;
  let price;

  const perUnit = prices.filter((fact) => fact.value.unit === usage.unit);
  if (perUnit.length > 0) {
    if (perUnit.length !== 1 || prices.length !== 1) return limitation("ambiguous_tier", { plan });
    if (!usage.uniform) return limitation("distribution_unknown");
    [price] = perUnit;
    if (price.value.period !== "month") return limitation("rate_period", { plan });
    const monthly = decimal(usage.perMonth[0]);
    const minimums = forPlan(facts, "plan.minimum", plan).filter((fact) => fact.value?.type === "money" && sameTier(fact, price));
    if (minimums.length > 1) return limitation("ambiguous_minimum", { plan });
    const spend = mul(decimal(price.value.amount), monthly);
    inputs.push({ name: "rate", claimVersionId: price.versionId, value: price.value.amount });
    inputs.push({ name: "usage", contextField: "volume", value: usage.perMonth[0] });
    if (minimums.length === 1) {
      const [minimum] = minimums;
      if (minimum.value.period !== "month" || minimum.value.currency !== price.value.currency) return limitation("minimum_terms", { plan });
      kind = "per_unit_minimum";
      inputs.unshift({ name: "minimum", claimVersionId: minimum.versionId, value: minimum.value.amount });
      dependencies.push(minimum.versionId);
      total = mul(max(decimal(minimum.value.amount), spend), TWELVE);
    } else {
      kind = "per_unit";
      total = mul(spend, TWELVE);
    }
    assumptions.push("same_volume_each_month");
  } else {
    // Flat tiers: every tier needs a proven allowance in the buyer's unit.
    const tiers = [];
    for (const fact of prices) {
      const limits = forPlan(facts, "plan.limit", plan)
        .filter((limit) => limit.value?.type === "quantity" && limit.subject?.meter === usage.unit && limit.value.unit === usage.unit && sameTier(limit, fact));
      if (limits.length !== 1) return limitation(limits.length === 0 ? "missing_limit" : "ambiguous_tier", { plan });
      const check = fits(usage, limits[0]);
      if (check.unknown) return limitation(check.unknown, { plan });
      tiers.push({ price: fact, limit: limits[0], fits: check.fits });
    }
    const covering = tiers.filter((tier) => tier.fits)
      .sort((a, b) => compare(decimal(a.limit.value.amount), decimal(b.limit.value.amount)));
    if (covering.length > 1 && compare(decimal(covering[0].limit.value.amount), decimal(covering[1].limit.value.amount)) === 0) {
      return limitation("ambiguous_tier", { plan });
    }
    if (covering.length > 0) {
      const [tier] = covering;
      price = tier.price;
      dependencies.push(tier.limit.versionId);
      inputs.push({ name: "rate", claimVersionId: price.versionId, value: price.value.amount });
      if (price.value.period === "month") {
        kind = "monthly_flat";
        total = mul(decimal(price.value.amount), TWELVE);
      } else if (price.value.period === "year") {
        kind = "yearly_flat";
        total = decimal(price.value.amount);
      } else {
        return limitation("rate_period", { plan });
      }
      if (tier.limit.value.period === "month" && usage.uniform) assumptions.push("same_volume_each_month");
    } else {
      // Overage only on a single monthly tier with a proven per-unit charge.
      const overages = forPlan(facts, "plan.overage", plan).filter((fact) => fact.value?.type === "money" && fact.value.unit === usage.unit);
      const [tier] = tiers;
      if (tiers.length !== 1 || overages.length !== 1 || !sameTier(overages[0], tier.price)) return limitation("no_tier_covers", { plan });
      if (!usage.uniform || tier.price.value.period !== "month" || tier.limit.value.period !== "month" || overages[0].value.period !== "month") {
        return limitation("overage_terms", { plan });
      }
      const [overage] = overages;
      price = tier.price;
      kind = "overage";
      const monthly = decimal(usage.perMonth[0]);
      const extra = max(ZERO, sub(monthly, decimal(tier.limit.value.amount)));
      total = mul(add(decimal(price.value.amount), mul(extra, decimal(overage.value.amount))), TWELVE);
      inputs.push(
        { name: "rate", claimVersionId: price.versionId, value: price.value.amount },
        { name: "usage", contextField: "volume", value: usage.perMonth[0] },
        { name: "included", claimVersionId: tier.limit.versionId, value: tier.limit.value.amount },
        { name: "overage", claimVersionId: overage.versionId, value: overage.value.amount },
      );
      dependencies.push(tier.limit.versionId, overage.versionId);
      assumptions.push("same_volume_each_month");
      if (overage.value.currency !== price.value.currency) return limitation("currency_mismatch", { plan });
    }
  }

  const currency = price.value.currency;
  const fees = [];
  for (const versionId of requiredFees) {
    const fee = facts.find((fact) => fact.versionId === versionId);
    if (!fee || fee.predicate !== "plan.fee") return limitation("missing_fee", { plan });
    if (fee.value?.type === "closed_price") return limitation("closed_fee", { plan });
    if (fee.value?.type !== "money" || fee.value.currency !== currency) return limitation(fee.value?.type === "money" ? "currency_mismatch" : "missing_fee", { plan });
    if (!["month", "year", "one_time"].includes(fee.value.period)) return limitation("fee_period", { plan });
    const monthly = fee.value.period === "month";
    fees.push({ monthly });
    inputs.push({ name: `fee${fees.length}`, claimVersionId: fee.versionId, value: fee.value.amount });
    total = add(total, monthly ? mul(decimal(fee.value.amount), TWELVE) : decimal(fee.value.amount));
    dependencies.push(fee.versionId);
  }

  if (decimalPlaces(total) > 2) return limitation("unknown_rounding", { plan });

  const basis = priceBasis(facts, plan);
  const commitment = commitmentMonths(facts, plan);
  for (const fact of [basis.fact, commitment.fact, ...forPlan(facts, "plan.billing", plan)]) {
    if (fact) dependencies.push(fact.versionId);
  }
  dependencies.unshift(price.versionId);

  return {
    ok: true,
    kind,
    fees,
    calculation: {
      key: "annual",
      formula: sideFormula(kind, "", fees),
      inputs,
      result: { value: toNumber(total), unit: "account", currency, period: "year" },
    },
    dependencies: [...new Set(dependencies)],
    assumptions,
    basis: basis.basis,
    commitmentMonths: commitment.months,
  };
}

// Both sides on the same load. A difference is named only when currency,
// period, price basis and commitment are proven to be the same.
export function comparePairCost({ a, b }) {
  const calculations = [];
  const limitations = [];
  for (const [side, result] of [["a", a], ["b", b]]) {
    if (result.ok) calculations.push({ ...result.calculation, key: `${side}-annual` });
    else limitations.push({ side, ...result.limitation });
  }
  if (!a.ok || !b.ok) return { calculations, limitations };

  if (a.calculation.result.currency !== b.calculation.result.currency) limitations.push({ code: "currency_mismatch" });
  for (const [side, result] of [["a", a], ["b", b]]) {
    if (result.basis !== "fixed") limitations.push({ side, code: result.basis === "from" ? "starting_price" : "price_basis_unknown" });
    if (result.commitmentMonths === null) limitations.push({ side, code: "commitment_unknown" });
  }
  if (a.commitmentMonths && b.commitmentMonths && compare(a.commitmentMonths, b.commitmentMonths) !== 0) {
    limitations.push({ code: "commitment_mismatch" });
  }
  if (limitations.length > 0) return { calculations, limitations };

  const prefix = (inputs, p) => inputs.map((input) => ({ ...input, name: `${p}${input.name}` }));
  const value = sub(decimal(a.calculation.result.value), decimal(b.calculation.result.value));
  calculations.push({
    key: "annual-difference",
    formula: `(${sideFormula(a.kind, "a_", a.fees)}) - (${sideFormula(b.kind, "b_", b.fees)})`,
    inputs: [...prefix(a.calculation.inputs, "a_"), ...prefix(b.calculation.inputs, "b_")],
    result: { value: toNumber(value), unit: "account", currency: a.calculation.result.currency, period: "year" },
  });
  return { calculations, limitations };
}
