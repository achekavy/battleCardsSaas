// Independent recalculation of a Calculation from its primary inputs.
// Exact decimal arithmetic on BigInt, a small parser instead of eval, and a
// fixed grammar of allowed formulas. Any doubt — no numeric conclusion.

export class CalculationError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "CalculationError";
    this.code = code;
  }
}

// ---------- exact decimals ----------

const MAX_SCALE = 12;

export function decimal(value) {
  if (typeof value === "bigint") return { n: value, s: 0 };
  if (typeof value !== "number" || !Number.isFinite(value)) throw new CalculationError("bad_number");
  const text = String(value);
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(text);
  if (!match) throw new CalculationError("bad_number");
  const [, sign, whole, fraction = "", exponent = "0"] = match;
  let digits = whole + fraction;
  let scale = fraction.length - Number(exponent);
  if (scale < 0) {
    digits += "0".repeat(-scale);
    scale = 0;
  }
  return normalize({ n: BigInt(sign + digits), s: scale });
}

function normalize({ n, s }) {
  while (s > 0 && n % 10n === 0n) {
    n /= 10n;
    s -= 1;
  }
  return { n, s };
}

function align(a, b) {
  const s = Math.max(a.s, b.s);
  return [a.n * 10n ** BigInt(s - a.s), b.n * 10n ** BigInt(s - b.s), s];
}

export const add = (a, b) => { const [x, y, s] = align(a, b); return normalize({ n: x + y, s }); };
export const sub = (a, b) => { const [x, y, s] = align(a, b); return normalize({ n: x - y, s }); };
export const mul = (a, b) => normalize({ n: a.n * b.n, s: a.s + b.s });
export const compare = (a, b) => { const [x, y] = align(a, b); return x < y ? -1 : x > y ? 1 : 0; };
export const max = (a, b) => (compare(a, b) >= 0 ? a : b);
export const min = (a, b) => (compare(a, b) <= 0 ? a : b);

export function div(a, b) {
  if (b.n === 0n) throw new CalculationError("division_by_zero");
  const [x, y] = align(a, b);
  for (let s = 0; s <= MAX_SCALE; s += 1) {
    const numerator = x * 10n ** BigInt(s);
    if (numerator % y === 0n) return normalize({ n: numerator / y, s });
  }
  throw new CalculationError("precision_loss");
}

export function toNumber(value) {
  const number = Number(`${value.n}e-${value.s}`);
  if (compare(decimal(number), value) !== 0) throw new CalculationError("precision_loss");
  return number;
}

export const decimalPlaces = (value) => normalize(value).s;

// ---------- parser ----------

function tokenize(formula) {
  const tokens = [];
  const pattern = /\s*(?:(\d+(?:\.\d+)?)|([A-Za-z_][A-Za-z0-9_]*)|([-+*/(),]))/y;
  let position = 0;
  while (position < formula.length) {
    if (/^\s*$/.test(formula.slice(position))) break;
    pattern.lastIndex = position;
    const match = pattern.exec(formula);
    if (!match) throw new CalculationError("bad_formula");
    position = pattern.lastIndex;
    if (match[1]) tokens.push({ type: "number", value: match[1] });
    else if (match[2]) tokens.push({ type: "name", value: match[2] });
    else tokens.push({ type: "op", value: match[3] });
  }
  return tokens;
}

export function parseFormula(formula) {
  if (typeof formula !== "string" || formula.length > 500) throw new CalculationError("bad_formula");
  const tokens = tokenize(formula);
  let index = 0;
  const peek = () => tokens[index];
  const take = (value) => {
    const token = tokens[index];
    if (!token || (value !== undefined && token.value !== value)) throw new CalculationError("bad_formula");
    index += 1;
    return token;
  };

  function expression() {
    let node = term();
    while (peek()?.value === "+" || peek()?.value === "-") node = { op: take().value, left: node, right: term() };
    return node;
  }
  function term() {
    let node = factor();
    while (peek()?.value === "*" || peek()?.value === "/") node = { op: take().value, left: node, right: factor() };
    return node;
  }
  function factor() {
    const token = take();
    if (token.type === "number") return { number: token.value };
    if (token.value === "(") {
      const node = expression();
      take(")");
      return node;
    }
    if (token.type === "name" && (token.value === "max" || token.value === "min") && peek()?.value === "(") {
      take("(");
      const left = expression();
      take(",");
      const right = expression();
      take(")");
      return { op: token.value, left, right };
    }
    if (token.type === "name" && token.value !== "max" && token.value !== "min") return { name: token.value };
    throw new CalculationError("bad_formula");
  }

  const tree = expression();
  if (index !== tokens.length) throw new CalculationError("bad_formula");
  return tree;
}

export function evaluate(tree, values) {
  if (tree.number !== undefined) {
    const [whole, fraction = ""] = tree.number.split(".");
    return normalize({ n: BigInt(whole + fraction), s: fraction.length });
  }
  if (tree.name !== undefined) {
    if (!values.has(tree.name)) throw new CalculationError("unknown_input");
    return values.get(tree.name);
  }
  const left = evaluate(tree.left, values);
  const right = evaluate(tree.right, values);
  return { "+": add, "-": sub, "*": mul, "/": div, max, min }[tree.op](left, right);
}

// ---------- allowed formulas ----------
// Side total for one year, built only from these shapes (prefix p = "a_"/"b_"/""):
//   p_rate * 12                                  monthly flat rate
//   p_rate                                       yearly flat rate
//   p_rate * p_usage * 12                         monthly per-unit rate
//   max(p_minimum, p_rate * p_usage) * 12         per-unit rate with a monthly minimum
//   (p_rate + max(0, p_usage - p_included) * p_overage) * 12
// plus any number of fee terms: "+ p_feeN * 12" (monthly) or "+ p_feeN" (yearly or one-time).
// A difference is "(<side a>) - (<side b>)".
// Separately, a monthly allowance for a year: "included * 12" (a quantity, never part of a difference).

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const name = (value) => ({ name: value });
const twelve = { number: "12" };

function baseShapes(p) {
  return [
    { kind: "monthly_flat", tree: { op: "*", left: name(`${p}rate`), right: twelve }, roles: { [`${p}rate`]: { value: "money", period: "month", flat: true } } },
    { kind: "yearly_flat", tree: name(`${p}rate`), roles: { [`${p}rate`]: { value: "money", period: "year", flat: true } } },
    {
      kind: "per_unit",
      tree: { op: "*", left: { op: "*", left: name(`${p}rate`), right: name(`${p}usage`) }, right: twelve },
      roles: { [`${p}rate`]: { value: "money", period: "month", perUnit: true }, [`${p}usage`]: { value: "usage" } },
    },
    {
      kind: "per_unit_minimum",
      tree: { op: "*", left: { op: "max", left: name(`${p}minimum`), right: { op: "*", left: name(`${p}rate`), right: name(`${p}usage`) } }, right: twelve },
      roles: {
        [`${p}minimum`]: { value: "money", period: "month", flat: true },
        [`${p}rate`]: { value: "money", period: "month", perUnit: true },
        [`${p}usage`]: { value: "usage" },
      },
    },
    {
      kind: "overage",
      tree: {
        op: "*",
        left: { op: "+", left: name(`${p}rate`), right: { op: "*", left: { op: "max", left: { number: "0" }, right: { op: "-", left: name(`${p}usage`), right: name(`${p}included`) } }, right: name(`${p}overage`) } },
        right: twelve,
      },
      roles: {
        [`${p}rate`]: { value: "money", period: "month", flat: true },
        [`${p}usage`]: { value: "usage" },
        [`${p}included`]: { value: "quantity", period: "month" },
        [`${p}overage`]: { value: "money", period: "month", perUnit: true },
      },
    },
  ];
}

export function sideFormula(kind, prefix = "", fees = []) {
  const shape = baseShapes(prefix).find((entry) => entry.kind === kind);
  if (!shape) throw new CalculationError("bad_formula");
  const base = {
    monthly_flat: `${prefix}rate * 12`,
    yearly_flat: `${prefix}rate`,
    per_unit: `${prefix}rate * ${prefix}usage * 12`,
    per_unit_minimum: `max(${prefix}minimum, ${prefix}rate * ${prefix}usage) * 12`,
    overage: `(${prefix}rate + max(0, ${prefix}usage - ${prefix}included) * ${prefix}overage) * 12`,
  }[kind];
  return [base, ...fees.map((fee, index) => (fee.monthly ? `${prefix}fee${index + 1} * 12` : `${prefix}fee${index + 1}`))].join(" + ");
}

// Returns roles for every input name, or null when the tree is not a side total.
function matchSide(tree, p) {
  const fees = [];
  let node = tree;
  // Fee terms are the right operands of a left-leaning "+" chain.
  for (;;) {
    const base = baseShapes(p).find((shape) => same(shape.tree, node));
    if (base) {
      const roles = { ...base.roles };
      fees.reverse().forEach((fee, index) => {
        if (fee.name !== `${p}fee${index + 1}`) throw new CalculationError("formula_not_allowed");
        roles[fee.name] = { value: "money", period: fee.monthly ? "month" : "year_or_once", flat: true };
      });
      return roles;
    }
    if (node.op !== "+") return null;
    const right = node.right;
    if (right.name && /fee\d+$/.test(right.name)) fees.push({ name: right.name, monthly: false });
    else if (right.op === "*" && right.left.name && /fee\d+$/.test(right.left.name) && same(right.right, twelve)) fees.push({ name: right.left.name, monthly: true });
    else return null;
    node = node.left;
  }
}

const allowanceTree = { op: "*", left: name("included"), right: twelve };

export function matchFormula(formula) {
  const tree = parseFormula(formula);
  if (same(tree, allowanceTree)) return { tree, sides: { "": { included: { value: "quantity", period: "month", anyUnit: true } } }, quantity: true };
  const side = matchSide(tree, "");
  if (side) return { tree, sides: { "": side } };
  if (tree.op === "-") {
    const a = matchSide(tree.left, "a_");
    const b = matchSide(tree.right, "b_");
    if (a && b) return { tree, sides: { a_: a, b_: b } };
  }
  throw new CalculationError("formula_not_allowed");
}

// ---------- recalculation ----------

// facts: Map versionId → { value } of the one product a side total belongs to,
// or { a: Map, b: Map } for a difference, so an input of one side can never be
// read from the other product.
// usage: { amount: number, unit, period: "month" } of the trusted context.
export function recalculate(calculation, { facts, usage }) {
  const { sides, quantity } = matchFormula(calculation.formula);
  const difference = "a_" in sides;
  if (difference !== !(facts instanceof Map)) throw new CalculationError("side_facts");
  const factsOf = (name) => (difference ? facts[name.slice(0, 1)] : facts);
  const roles = Object.assign({}, ...Object.values(sides));
  const values = new Map();
  const currencies = new Set();
  const units = new Set();
  // Every fact of one side belongs to one plan, billing and tier; plan-wide facts carry none.
  const scopes = new Map();
  const sameScope = (name, fact) => {
    const side = difference ? name.slice(0, 2) : "";
    const scope = scopes.get(side) ?? { plan: new Set(), billing: new Set(), volume: new Set() };
    scopes.set(side, scope);
    if (fact.subject?.plan) scope.plan.add(fact.subject.plan);
    if (fact.conditions?.billing) scope.billing.add(fact.conditions.billing);
    if (fact.conditions?.volume) scope.volume.add(fact.conditions.volume);
    if (Object.values(scope).some((set) => set.size > 1)) throw new CalculationError("mixed_terms");
  };

  if (new Set(calculation.inputs.map((input) => input.name)).size !== calculation.inputs.length) {
    throw new CalculationError("duplicate_input");
  }
  for (const input of calculation.inputs) {
    const role = roles[input.name];
    if (!role) throw new CalculationError("unknown_input");
    const hasClaim = typeof input.claimVersionId === "string";
    const hasContext = typeof input.contextField === "string";
    if (hasClaim === hasContext) throw new CalculationError("input_source");

    let source;
    if (role.value === "usage") {
      if (!hasContext || input.contextField !== "volume" || !usage || usage.period !== "month") throw new CalculationError("input_source");
      source = usage.amount;
    } else {
      if (!hasClaim) throw new CalculationError("input_source");
      const fact = factsOf(input.name)?.get(input.claimVersionId);
      if (!fact) throw new CalculationError("unknown_basis");
      sameScope(input.name, fact);
      const value = fact.value;
      if (role.value === "money") {
        if (value?.type !== "money") throw new CalculationError("value_type");
        const periodOk = role.period === "year_or_once" ? ["year", "one_time"].includes(value.period) : value.period === role.period;
        if (!periodOk) throw new CalculationError("period_mismatch");
        if (role.perUnit && value.unit !== usage?.unit) throw new CalculationError("unit_mismatch");
        if (role.flat && value.unit !== "account") throw new CalculationError("unit_mismatch");
        currencies.add(value.currency);
      } else if (role.value === "quantity") {
        if (value?.type !== "quantity" || value.period !== role.period) throw new CalculationError("unit_mismatch");
        if (role.anyUnit) units.add(value.unit);
        else if (value.unit !== usage?.unit) throw new CalculationError("unit_mismatch");
      }
      source = value.amount;
    }
    if (compare(decimal(input.value), decimal(source)) !== 0) throw new CalculationError("input_value");
    values.set(input.name, decimal(source));
  }
  for (const required of Object.keys(roles)) if (!values.has(required)) throw new CalculationError("unknown_input");

  // One currency per side; a difference also needs the same currency on both sides.
  // An allowance has no currency and keeps the unit of its source.
  if (currencies.size !== (quantity ? 0 : 1) || units.size !== (quantity ? 1 : 0)) throw new CalculationError("currency_mismatch");
  const [currency] = currencies;
  const unit = quantity ? [...units][0] : "account";

  const result = evaluate(parseFormula(calculation.formula), values);
  if (decimalPlaces(result) > 2) throw new CalculationError("unknown_rounding");
  const expected = calculation.result;
  if (expected.unit !== unit || expected.period !== "year" || expected.currency !== currency) {
    throw new CalculationError("result_dimension");
  }
  if (compare(decimal(expected.value), result) !== 0) throw new CalculationError("result_value");
  return quantity ? { value: result, unit } : { value: result, currency };
}
