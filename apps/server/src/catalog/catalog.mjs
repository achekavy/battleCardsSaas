import checklist from "./checklist.json" with { type: "json" };
import terms from "./terms.json" with { type: "json" };

const predicates = new Map();
for (const [sectionNumber, entries] of Object.entries(checklist)) {
  const section = Number(sectionNumber);
  for (const [predicate, [subject, types, question]] of Object.entries(entries)) {
    const requiredSubject = subject ? subject.split(" ") : [];
    const allowedSubject = new Set(requiredSubject);
    if (section <= 8) {
      allowedSubject.add("module").add("plan");
    }
    if (section >= 2 && section <= 7) {
      for (const field of ["capability", "action", "meter", "mode", "method"]) {
        allowedSubject.add(field);
      }
    }
    if (section === 3 || section === 4) {
      allowedSubject.add("system").add("object");
    }
    if ([5, 7, 8].includes(section)) {
      allowedSubject.add("document");
    }
    if (section === 7) {
      allowedSubject.add("channel");
    }
    predicates.set(predicate, Object.freeze({
      section,
      predicate,
      requiredSubject: Object.freeze(requiredSubject),
      allowedSubject: Object.freeze([...allowedSubject]),
      valueTypes: Object.freeze(types.split(" ")),
      question,
      detail: predicate.endsWith(".detail"),
    }));
  }
}

export function getPredicate(predicate) {
  return predicates.get(predicate);
}

export function listQuestions({ includeDetails = false } = {}) {
  return [...predicates.values()].filter((entry) => includeDetails || !entry.detail);
}

export function normalizeTermName(name) {
  return name.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
}

export const seedTerms = Object.freeze(Object.entries(terms).flatMap(([kind, entries]) =>
  Object.entries(entries).map(([key, [label, ...aliases]]) => Object.freeze({
    kind, key, label, aliases: Object.freeze(aliases),
  })),
));

const termsByKind = new Map();
for (const { kind, key, label, aliases } of seedTerms) {
  if (!termsByKind.has(kind)) termsByKind.set(kind, new Map());
  const index = termsByKind.get(kind);
  for (const name of [key, label, ...aliases]) {
    const normalized = normalizeTermName(name);
    const previous = index.get(normalized);
    if (previous !== undefined && previous !== key) {
      throw new Error(`Ambiguous term in ${kind}: ${name}`);
    }
    index.set(normalized, key);
  }
}

export function lookupTerm(kind, name) {
  return termsByKind.get(kind)?.get(normalizeTermName(name));
}
