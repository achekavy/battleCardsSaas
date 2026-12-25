// Code checks of one fragment's words against its linked bases. A matching
// number never proves the sentence; a missing or contradicting one disproves it.
// Returns problem codes only, never the text itself.

const CURRENCY_SYMBOL = { "$": "USD", "€": "EUR", "£": "GBP" };
const AUTOMATIC = /\bautomatic(?:ally)?\b|\bwithout (?:a )?(?:rep )?click/i;
const MANUAL = /\bmanual(?:ly)?\b|\bon click\b|\bone click\b|\bwith one click\b|\bby hand\b/i;
const API = /\bAPI\b/;
const SWITCH = /\bswitch(?:ed|es|ing)?\b|\bmoved (?:from|to)\b|\bmigrated\b/i;
const CHOICE = /\bchose\b|\bselected\b|\bpicked\b|\bwent with\b/i;

// Numbers as written: "$2,988", "12,000", "14-day", "0.05".
export function numbersIn(text) {
  return [...text.matchAll(/(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)/g)].map(([value]) => Number(value.replaceAll(",", "")));
}

function valuesOf(bases) {
  const numbers = new Set();
  const currencies = new Set();
  for (const fact of bases.facts) {
    const { value } = fact;
    if (typeof value?.amount === "number") numbers.add(value.amount);
    if (value?.currency) currencies.add(value.currency);
    for (const text of [value?.text, value?.condition, fact.conditions?.volume]) for (const number of numbersIn(String(text ?? ""))) numbers.add(number);
    if (fact.conditions?.currency) currencies.add(fact.conditions.currency);
  }
  for (const calculation of bases.calculations) {
    numbers.add(calculation.result.value);
    if (calculation.result.currency) currencies.add(calculation.result.currency);
    for (const input of calculation.inputs) numbers.add(input.value);
  }
  return { numbers, currencies };
}

const mentions = (text, name) => typeof name === "string" && name !== "" && text.toLowerCase().includes(name.toLowerCase());

// bases: { facts: linked facts, calculations: linked calculations, events: linked events }
// pair: { names: { seller, competitor }, sellerProductId, competitorProductId, plans: Set of plan names of both products }
export function fragmentProblems(text, bases, pair) {
  const problems = [];
  const { numbers, currencies } = valuesOf(bases);

  for (const number of numbersIn(text)) {
    if (!numbers.has(number)) problems.push("number_unsupported");
  }
  for (const [symbol, code] of Object.entries(CURRENCY_SYMBOL)) {
    if (text.includes(symbol) && !currencies.has(code)) problems.push("currency_unsupported");
  }

  // A plan named in the text must be a plan of the linked facts.
  const linkedPlans = new Set(bases.facts.map(({ subject }) => subject?.plan).filter(Boolean));
  for (const plan of pair.plans ?? []) {
    if (new RegExp(`\\b${plan.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(text) && !linkedPlans.has(plan)) problems.push("plan_unsupported");
  }

  // The way of acting must match: manual is not automatic, an API is not built in.
  const modes = new Set(bases.facts.map(({ subject }) => subject?.mode).filter(Boolean));
  const methods = new Set(bases.facts.map(({ subject }) => subject?.method).filter(Boolean));
  if (AUTOMATIC.test(text) && !modes.has("automatic")) problems.push("mode_unsupported");
  if (MANUAL.test(text) && !modes.has("manual")) problems.push("mode_unsupported");
  if (API.test(text) && !methods.has("api") && !bases.facts.some(({ subject }) => subject?.module === "developer-api")) problems.push("method_unsupported");

  // Customer stories keep their kind and direction.
  if (SWITCH.test(text) || CHOICE.test(text)) {
    const kinds = new Set(bases.events.map(({ kind }) => kind));
    if (SWITCH.test(text) && !kinds.has("switched")) problems.push("story_kind");
    if (CHOICE.test(text) && !kinds.has("chose") && !kinds.has("switched") && !kinds.has("evaluated")) problems.push("story_kind");
    const nameOf = (productId) => (productId === pair.sellerProductId ? pair.names.seller : productId === pair.competitorProductId ? pair.names.competitor : null);
    for (const event of bases.events.filter(({ kind }) => kind === "switched")) {
      const from = nameOf(event.participants.find(({ role }) => role === "from")?.productId);
      const to = nameOf(event.participants.find(({ role }) => role === "to")?.productId);
      const fromMatch = /\bfrom\s+([A-Z][\w.]*(?:\s[A-Z][\w.]*)?)/.exec(text);
      const toMatch = /\bto\s+([A-Z][\w.]*(?:\s[A-Z][\w.]*)?)/.exec(text);
      if (fromMatch && from && !mentions(fromMatch[1], from) && (mentions(fromMatch[1], pair.names.seller) || mentions(fromMatch[1], pair.names.competitor))) problems.push("story_direction");
      if (toMatch && to && !mentions(toMatch[1], to) && (mentions(toMatch[1], pair.names.seller) || mentions(toMatch[1], pair.names.competitor))) problems.push("story_direction");
    }
  }
  return [...new Set(problems)];
}

// The same applicability rules as the comparison: region, customer type and plans of the context.
export function inapplicable(fact, context = {}) {
  const region = fact.conditions?.region;
  if (region && context.region && region !== context.region) return "region";
  const customerType = fact.conditions?.customerType;
  if (customerType && context.customerType && customerType !== context.customerType) return "customer_type";
  return null;
}
