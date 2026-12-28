// Code checks of one fragment's words against its linked bases. A matching
// number never proves the sentence: money keeps its currency and period, a
// count stays a count, a plan keeps its own values, mode, object and action.
// Returns problem codes only, never the text itself.

const CURRENCY_SYMBOL = { "$": "USD", "€": "EUR", "£": "GBP" };
const CURRENCY_WORD = { usd: "USD", dollar: "USD", dollars: "USD", eur: "EUR", euro: "EUR", euros: "EUR", gbp: "GBP", pound: "GBP", pounds: "GBP" };
const AUTOMATIC = /\bautomatic(?:ally)?\b|\bwithout (?:a )?(?:rep )?click/i;
const MANUAL = /\bmanual(?:ly)?\b|\bon click\b|\bone click\b|\bwith one click\b|\bby hand\b/i;
// "Reps skip a manual step", "you don't send them by hand": a promise of the automatic way,
// not of the manual one. The denial must stand in the same clause.
const NOT_MANUAL = /(?:\b(?:skip(?:s|ping)?|avoid(?:s|ing)?|without|no|not|never|less|fewer|instead of|rather than)\b|n['’]t\b)[^.;,:]{0,40}?\b(?:manual(?:ly)?|by hand)\b/gi;
const API = /\bAPI\b/;
const SWITCH = /\bswitch(?:ed|es|ing)?\b|\bmoved (?:from|to)\b|\bmigrated\b|\breplac(?:e|ed|es|ing)\b|\bleft\b[^.;]*\bfor\b/i;
const CHOICE = /\bchose\b|\bselected\b|\bpicked\b|\bwent with\b/i;
const OBJECTS = { company: "company", companies: "company", contact: "contact", contacts: "contact", deal: "deal", deals: "deal", lead: "lead", leads: "lead", task: "task", tasks: "task" };
const ACTIONS = [
  [/\bcreat(?:e|es|ed|ing)\b/i, "create-in"],
  [/\b(?:send|sends|sent|sending|push|pushes|pushed)\b/i, "send-to"],
  [/\bsync(?:s|ed|ing)?\b|\bsynchroni[sz](?:e|es|ed|ing)\b/i, "sync"],
  [/\bupdat(?:e|es|ed|ing)\b/i, "update"],
];
const NAME = "([A-Z][\\w.]*(?:\\s[A-Z][\\w.]*)?)";

const SMALL = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const SCALE = { hundred: 100, thousand: 1000, million: 1000000 };
const WORD = new RegExp(`\\b(?:(?:one|${Object.keys(SMALL).join("|")})(?:[\\s-]+(?:and[\\s-]+)?(?:one|${[...Object.keys(SMALL), ...Object.keys(SCALE)].join("|")}))*)\\b`, "gi");

// Numbers written out: "twelve thousand", "two hundred forty-nine". A lone "one" is not a number claim.
function wordNumbers(text) {
  const found = [];
  for (const match of text.matchAll(WORD)) {
    const words = match[0].toLowerCase().split(/[\s-]+/).filter((word) => word !== "and");
    if (words.length === 1 && words[0] === "one") continue;
    let total = 0;
    let current = 0;
    for (const word of words) {
      if (word === "one") current += 1;
      else if (SMALL[word]) current += SMALL[word];
      else if (word === "hundred") current = (current || 1) * 100;
      else { total += (current || 1) * SCALE[word]; current = 0; }
    }
    found.push({ value: total + current, index: match.index, end: match.index + match[0].length });
  }
  return found;
}

// Numbers as written: "$2,988", "12,000", "14-day", "0.05", "twelve thousand".
export function numbersIn(text) {
  return mentionsOfNumbers(text).map(({ value }) => value);
}

function mentionsOfNumbers(text) {
  const digits = [...text.matchAll(/(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)/g)]
    .map((match) => ({ value: Number(match[0].replaceAll(",", "")), index: match.index, end: match.index + match[0].length }));
  return [...digits, ...wordNumbers(text)].sort((left, right) => left.index - right.index);
}

// Currency written next to the number and the rate period right after it.
function moneyOf(text, { index, end }) {
  const before = text.slice(Math.max(0, index - 5), index);
  const after = text.slice(end, end + 24);
  let currency = null;
  const symbol = /([$€£])\s?$/.exec(before);
  if (symbol) currency = CURRENCY_SYMBOL[symbol[1]];
  const codeBefore = /\b(USD|EUR|GBP)\s?$/i.exec(before);
  if (codeBefore) currency = codeBefore[1].toUpperCase();
  const word = /^\s?([a-z]+)/i.exec(after);
  if (word && CURRENCY_WORD[word[1].toLowerCase()]) currency = CURRENCY_WORD[word[1].toLowerCase()];
  if (!currency) return null;
  const rest = after.replace(/^\s?(?:usd|eur|gbp|dollars?|euros?|pounds?)\b/i, "");
  const period = /^\s*(?:a|per|\/|each)\s*(year|yr|annum|month|mo)\b/i.exec(rest) ?? /^\s*(annually|yearly|monthly)\b/i.exec(rest);
  const unit = period?.[1].toLowerCase();
  return { currency, period: unit ? (/^(year|yr|annum|annually|yearly)$/.test(unit) ? "year" : "month") : null };
}

function valuesOf(facts, calculations) {
  const money = [];
  const plain = new Set();
  const currencies = new Set();
  for (const fact of facts) {
    const { value } = fact;
    if (value?.type === "money" && typeof value.amount === "number") money.push({ amount: value.amount, currency: value.currency, period: value.period ?? null });
    else if (typeof value?.amount === "number") plain.add(value.amount);
    if (value?.currency) currencies.add(value.currency);
    if (fact.conditions?.currency) currencies.add(fact.conditions.currency);
    // A range such as "[0,1200]" separates its ends with a comma: these are two numbers, not one.
    for (const [end] of String(fact.conditions?.volume ?? "").matchAll(/\d+(?:\.\d+)?/g)) plain.add(Number(end));
    for (const text of [value?.text, value?.condition]) for (const number of numbersIn(String(text ?? ""))) plain.add(number);
  }
  for (const calculation of calculations) {
    const { result } = calculation;
    if (result.currency) {
      money.push({ amount: result.value, currency: result.currency, period: result.period ?? null });
      currencies.add(result.currency);
    } else plain.add(result.value);
    for (const input of calculation.inputs) if (input.contextField) plain.add(input.value);
  }
  return { money, plain, currencies };
}

// The accepted fact may state it in its own words ("manual on Starter"). A negated wording proves nothing.
const factSays = ({ value, vendorWording }, pattern) => [value?.text, value?.condition, vendorWording]
  .some((text) => typeof text === "string" && pattern.test(text) && !/\b(?:no|not|never|without)\b/i.test(text));

const mentions = (text, name) => typeof name === "string" && name !== "" && new RegExp(`\\b${escape(name)}\\b`, "i").test(text);
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Clauses keep a plan next to its own values and way of acting.
const clausesOf = (text) => text.split(/[;.!?]\s|[;!?]$|\.$|\bwhile\b|\bwhereas\b|\bbut\b/i).filter((clause) => clause.trim() !== "");

function clauseProblems(clause, bases, pair, problems) {
  const named = new Set([...(pair.plans ?? [])].filter((plan) => new RegExp(`\\b${escape(plan)}\\b`).test(clause)));
  // A fact about the whole product may itself name a plan ("14-day trial of Pro").
  // A fact of one plan speaks for that plan, whatever else its quote mentions, and for
  // the plans its own accepted value names ("shared support on Discover and Activate").
  const said = bases.facts.flatMap(({ subject, value, vendorWording, evidence = [] }) => [value?.text, value?.condition,
    ...(subject?.plan ? [] : [vendorWording, ...evidence.map(({ quote }) => quote)])]).filter(Boolean);
  const linkedPlans = new Set([
    ...bases.facts.map(({ subject }) => subject?.plan).filter(Boolean),
    ...[...named].filter((plan) => said.some((text) => new RegExp(`\\b${escape(plan)}\\b`).test(text))),
  ]);
  for (const plan of named) if (!linkedPlans.has(plan)) problems.push("plan_unsupported");

  // Bases of the plans named in this clause; plan-wide facts always count.
  const fits = (plans) => named.size === 0 || plans.length === 0 || plans.some((plan) => named.has(plan));
  const facts = bases.facts.filter(({ subject, value }) => fits(subject?.plan ? [subject.plan] : [])
    || [...named].some((plan) => [value?.text, value?.condition].some((text) => text && new RegExp(`\\b${escape(plan)}\\b`).test(text))));
  const planOf = new Map(bases.facts.map(({ versionId, subject }) => [versionId, subject?.plan]));
  const calculations = bases.calculations.filter(({ inputs }) => fits(inputs.map(({ claimVersionId }) => planOf.get(claimVersionId)).filter(Boolean)));
  const { money, plain, currencies } = valuesOf(facts, calculations);

  for (const number of mentionsOfNumbers(clause)) {
    const asMoney = moneyOf(clause, number);
    if (!asMoney) {
      if (!plain.has(number.value)) problems.push("number_unsupported");
      continue;
    }
    const same = money.filter(({ amount }) => amount === number.value);
    if (same.length === 0) problems.push("number_unsupported");
    else if (!same.some(({ currency }) => currency === asMoney.currency)) problems.push("currency_unsupported");
    else if (asMoney.period && !same.some(({ currency, period }) => currency === asMoney.currency && period === asMoney.period)) problems.push("period_unsupported");
  }
  for (const [symbol, code] of Object.entries(CURRENCY_SYMBOL)) {
    if (clause.includes(symbol) && !currencies.has(code)) problems.push("currency_unsupported");
  }

  // The way of acting must match: manual is not automatic, an API is not built in.
  const subjects = facts.map(({ subject }) => subject ?? {});
  const modes = new Set(subjects.map(({ mode }) => mode).filter(Boolean));
  const stated = (pattern) => facts.some((fact) => !fact.subject?.mode && factSays(fact, pattern));
  const affirmed = clause.replace(NOT_MANUAL, " ");
  if ((AUTOMATIC.test(clause) || affirmed !== clause) && !modes.has("automatic") && !stated(AUTOMATIC)) problems.push("mode_unsupported");
  if (MANUAL.test(affirmed) && !modes.has("manual") && !stated(MANUAL)) problems.push("mode_unsupported");
  const saysApi = facts.some((fact) => !fact.subject?.method && factSays(fact, API));
  if (API.test(clause) && !saysApi && !subjects.some(({ method, module }) => method === "api" || module === "developer-api")) problems.push("method_unsupported");

  // The object and the action of an integration: companies are not contacts, sending is not syncing.
  const objects = new Set(subjects.map(({ object }) => object).filter(Boolean));
  if (objects.size > 0) {
    // One accepted wording or quote may list several objects: "create companies, deals or tasks".
    for (const { subject, vendorWording, value, evidence } of facts) {
      const quotes = (evidence ?? []).map(({ quote }) => quote);
      for (const word of [vendorWording, ...quotes].join(" ").toLowerCase().match(/\b[a-z]+\b/g) ?? []) if (Object.hasOwn(OBJECTS, word)) objects.add(OBJECTS[word]);
      // A neighbouring fact about emails and phone numbers is about contacts.
      if (!subject?.object && (subject?.capability === "contact-reveal" || /\b(?:email|phone)\b/i.test(value?.text ?? ""))) objects.add("contact");
    }
    // "The lead" is the buyer in the conversation, not a record in the CRM.
    for (const word of clause.toLowerCase().replace(/\bthe lead\b(?:'s|’s)?/g, " ").match(/\b[a-z]+\b/g) ?? []) {
      if (Object.hasOwn(OBJECTS, word) && !objects.has(OBJECTS[word])) problems.push("object_unsupported");
    }
  }
  const actions = new Set(subjects.flatMap(({ action, capability }) => [action, capability === "crm-sync" ? "sync" : null]).filter(Boolean));
  if (actions.size > 0) {
    for (const [pattern, action] of ACTIONS) if (pattern.test(clause) && !actions.has(action)) problems.push("action_unsupported");
  }
}

// Who moved from whom: "from X to Y", "Y replaced X", "replaced X with Y", "left X for Y".
function directionsIn(text) {
  const found = [];
  for (const [pattern, fromIndex, toIndex] of [
    [new RegExp(`\\bfrom\\s+${NAME}`, "g"), 1, 0],
    [new RegExp(`\\bto\\s+${NAME}`, "g"), 0, 1],
    [new RegExp(`\\breplac(?:e|ed|es|ing)\\s+${NAME}\\s+with\\s+${NAME}`, "g"), 1, 2],
    [new RegExp(`${NAME}\\s+replac(?:e|ed|es|ing)\\s+${NAME}`, "g"), 2, 1],
    [new RegExp(`\\bleft\\s+${NAME}\\s+for\\s+${NAME}`, "g"), 1, 2],
  ]) {
    for (const match of text.matchAll(pattern)) found.push({ from: fromIndex ? match[fromIndex] : null, to: toIndex ? match[toIndex] : null });
  }
  return found;
}

// bases: { facts: linked facts with productId, calculations: linked calculations, events: linked events }
// pair: { names: { seller, competitor }, sellerProductId, competitorProductId, plans: Set of plan names, otherNames?: names of products outside the pair }
export function fragmentProblems(text, bases, pair) {
  const problems = [];

  // Names outside the pair never appear; a named side of the pair needs its own bases.
  const outside = bases.events.flatMap(({ participants }) => participants)
    .filter(({ productId }) => productId !== pair.sellerProductId && productId !== pair.competitorProductId)
    .map(({ name }) => name);
  if ([...outside, ...(pair.otherNames ?? [])].some((name) => mentions(text, name))) problems.push("foreign_name");
  const sides = new Set([
    ...bases.facts.map(({ productId }) => productId),
    ...bases.events.flatMap(({ participants }) => participants.map(({ productId }) => productId)),
  ]);
  if (mentions(text, pair.names?.seller) && !sides.has(pair.sellerProductId)) problems.push("product_unsupported");
  if (mentions(text, pair.names?.competitor) && !sides.has(pair.competitorProductId)) problems.push("product_unsupported");

  for (const clause of clausesOf(text)) clauseProblems(clause, bases, pair, problems);

  // Customer stories keep their kind and direction.
  if (SWITCH.test(text) || CHOICE.test(text)) {
    const kinds = new Set(bases.events.map(({ kind }) => kind));
    const nameOf = (productId) => (productId === pair.sellerProductId ? pair.names.seller : productId === pair.competitorProductId ? pair.names.competitor : null);
    const inPair = (name) => mentions(name, pair.names.seller) || mentions(name, pair.names.competitor);
    // A result "after the switch" may repeat its fact; who moved where always needs the story itself.
    const directed = directionsIn(text).some(({ from, to }) => (from && inPair(from)) || (to && inPair(to)));
    const retold = !kinds.size && !directed && bases.facts.some((fact) => fact.predicate?.startsWith("case.") && factSays(fact, SWITCH));
    if (SWITCH.test(text) && !kinds.has("switched") && !retold) problems.push("story_kind");
    if (CHOICE.test(text) && !kinds.has("chose") && !kinds.has("switched") && !kinds.has("evaluated")) problems.push("story_kind");
    for (const event of bases.events.filter(({ kind }) => kind === "switched")) {
      const from = nameOf(event.participants.find(({ role }) => role === "from")?.productId);
      const to = nameOf(event.participants.find(({ role }) => role === "to")?.productId);
      for (const direction of directionsIn(text)) {
        if (direction.from && from && inPair(direction.from) && !mentions(direction.from, from)) problems.push("story_direction");
        if (direction.to && to && inPair(direction.to) && !mentions(direction.to, to)) problems.push("story_direction");
      }
    }
  }
  return [...new Set(problems)];
}

// The same applicability rules as the comparison: region and customer type of the context.
export function inapplicable(fact, context = {}) {
  const region = fact.conditions?.region;
  if (region && context.region && region !== context.region) return "region";
  if (region && context.marketUnresolved) return "market_unresolved";
  const customerType = fact.conditions?.customerType;
  if (customerType && context.customerType && customerType !== context.customerType) return "customer_type";
  return null;
}
