import { createHash, randomUUID } from "node:crypto";
import { normalizePublicUrl } from "./public-url.mjs";
import { recordChange } from "./changes.mjs";

const requiredRoles = {
  evaluated: [["considered"]],
  chose: [["chosen"]],
  switched: [["from"], ["to"]],
  uses: [["used"]],
  left: [["from"]],
};
const allowedRoles = {
  evaluated: new Set(["considered"]),
  chose: new Set(["chosen", "considered"]),
  switched: new Set(["from", "to"]),
  uses: new Set(["used"]),
  left: new Set(["from"]),
};
// The quote must say what happened; a bare mention or a logo does not.
const kindWords = {
  evaluated: /\b(?:evaluat\w*|consider\w*|compar\w*|trial\w*|tested|shortlist\w*)\b/iu,
  chose: /\b(?:select\w*|chose|choos\w*|picked|went with|opted for|decided on)\b/iu,
  switched: /\b(?:switch\w*|migrat\w*|moved|replac\w*)\b/iu,
  uses: /\b(?:use[sd]?|using|customer of|runs on|relies on)\b/iu,
  left: /\b(?:left|stopped using|cancel\w*|churn\w*|dropped)\b/iu,
};
const eventLockNamespace = 1_945_319_406;

function normalizeName(name) {
  return name.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
}

function escaped(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace(/\s+/gu, "\\s+");
}

function names(text, name) {
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped(name.trim())}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

function hostOf(input) {
  if (!input) return null;
  try {
    return new URL(normalizePublicUrl(input, { external: false })).hostname.replace(/^www\./u, "");
  } catch {
    return null;
  }
}

function checkEvent(event, quotes, ownSides = new Set()) {
  for (const group of requiredRoles[event.kind]) {
    if (!event.participants.some(({ role }) => group.includes(role))) return "missing_role";
  }
  if (event.participants.some(({ role }) => !allowedRoles[event.kind].has(role))) return "unexpected_role";
  if (event.kind === "switched") {
    const from = event.participants.filter(({ role }) => role === "from").map(({ name }) => normalizeName(name));
    const to = event.participants.filter(({ role }) => role === "to").map(({ name }) => normalizeName(name));
    if (from.some((name) => to.includes(name))) return "same_direction";
  }
  // A logo shows a link at most: never a choice, a switch or its direction.
  if (event.confirmation === "logo_only" && event.kind !== "uses") return "logo_cannot_prove";
  const text = quotes.join("\n");
  if (!names(text, event.customer.name)) return "customer_not_supported";
  // On the vendor's own customer page a logo names the customer; the page owner is the user.
  if (event.participants.some(({ name }) => !names(text, name) && !(event.confirmation === "logo_only" && ownSides.has(name)))) {
    return "participant_not_supported";
  }
  if (event.confirmation !== "logo_only" && !kindWords[event.kind].test(text)) return "kind_not_supported";
  if (event.kind === "switched") {
    // The direction is explicit in one quote: "from X ... to Y".
    const from = event.participants.find(({ role }) => role === "from").name;
    const to = event.participants.find(({ role }) => role === "to").name;
    const direction = new RegExp(`\\bfrom\\s+${escaped(from)}\\b[^.]*?\\bto\\s+${escaped(to)}\\b`, "iu");
    if (!quotes.some((quote) => direction.test(quote))) return "direction_not_supported";
  }
  return null;
}

// Registry link for one side: a confirmed address, the delivering product, or a single exact name.
async function linkParticipant(tx, participant, productId) {
  const host = hostOf(participant.domain);
  if (host) {
    const { rows } = await tx.query(`
      SELECT DISTINCT product_id FROM kb.product_domain WHERE host = $1 AND path_prefix = '/' AND valid_to IS NULL
    `, [host]);
    if (rows.length === 1) return rows[0].product_id;
  }
  const { rows } = await tx.query(`
    SELECT DISTINCT p.id FROM kb.product p LEFT JOIN kb.product_name n ON n.product_id = p.id
    WHERE p.status <> 'merged' AND (lower(p.name) = $1 OR lower(n.name) = $1)
  `, [normalizeName(participant.name)]);
  if (productId && rows.some(({ id }) => id === productId)) return productId;
  return rows.length === 1 ? rows[0].id : null;
}

function participantKey({ role, productId, name }) {
  return `${role}:${productId ? `p:${productId}` : `n:${normalizeName(name)}`}`;
}

function dedupKey(customer, kind, participants, period) {
  const identity = [customer, kind, participants.map(participantKey).sort(), period ?? null];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

function sameSide(left, right) {
  return left.role === right.role && (
    (left.productId && left.productId === right.productId) || normalizeName(left.name) === normalizeName(right.name)
  );
}

async function storedParticipants(tx, eventId) {
  const { rows } = await tx.query(`
    SELECT ep.id, ep.role, ep.name, ep.product_id AS "productId", ep.mention_id AS "mentionId"
    FROM kb.event_participant ep WHERE ep.event_id = $1 ORDER BY ep.id
  `, [eventId]);
  return rows;
}

// A known case with the same customer, kind and sides; an unknown period matches a known one.
async function findSameCase(tx, customer, kind, period, participants) {
  const { rows } = await tx.query(`
    SELECT id, period, dedup_key FROM kb.customer_event
    WHERE (lower(customer_domain) = $1 OR lower(customer) = $1) AND kind = $2
    ORDER BY id
  `, [customer, kind]);
  for (const event of rows) {
    if (period && event.period && period !== event.period) continue;
    const stored = await storedParticipants(tx, event.id);
    const matches = stored.length === participants.length
      && participants.every((side) => stored.some((other) => sameSide(side, other)));
    if (matches) return { ...event, participants: stored };
  }
  return null;
}

async function saveMention(tx, participant, evidenceIds, createId) {
  const id = createId();
  await tx.query(`
    INSERT INTO kb.mention (id, name, domain, context, evidence_ids) VALUES ($1, $2, $3, 'customer event', $4)
  `, [id, participant.name.trim(), hostOf(participant.domain), evidenceIds]);
  return id;
}

async function signalCase(tx, event, kind, productIds, detectedAt, createId) {
  const changes = [];
  for (const productId of [...new Set(productIds)].sort()) {
    changes.push(await recordChange(tx, {
      kind: "new", productId, section: 8, predicate: `customer.${kind}`, detectedAt,
    }, { createId }));
  }
  return changes;
}

// Customer events of one batch -> events with roles, links, evidence and "new case" signals.
export async function recordEvents(tx, batch, recorded, { productId = batch.productId, recordedAt = new Date(), createId = randomUUID } = {}) {
  const accepted = [];
  const rejected = [];
  const changes = [];
  for (const event of batch.events) {
    const evidence = event.evidenceKeys.map((key) => recorded.evidence.get(key));
    if (!evidence.length || evidence.some((item) => !item)) {
      rejected.push({ key: event.key, reason: "rejected_dependency" });
      continue;
    }
    const customer = hostOf(event.customer.domain) ?? normalizeName(event.customer.name);
    await tx.query("SELECT pg_catalog.pg_advisory_xact_lock($1, pg_catalog.hashtext($2))", [eventLockNamespace, `${customer}:${event.kind}`]);
    const sides = [];
    for (const participant of event.participants) {
      sides.push({ ...participant, productId: await linkParticipant(tx, participant, productId) });
    }
    const vendorOnly = evidence.every(({ authorType }) => authorType === "vendor");
    const ownSides = new Set(vendorOnly ? sides.filter((side) => side.productId && side.productId === productId).map(({ name }) => name) : []);
    const reason = checkEvent(event, evidence.map(({ quote }) => quote), ownSides);
    if (reason) {
      rejected.push({ key: event.key, reason });
      continue;
    }
    const observedAt = evidence.map(({ observedAt }) => observedAt).sort().at(-1);
    const known = await findSameCase(tx, customer, event.kind, event.period, sides);
    let eventId;
    if (known) {
      eventId = known.id;
      // Later evidence can identify a side that was only a mention before.
      for (const side of sides.filter(({ productId: id }) => id)) {
        const stored = known.participants.find((other) => sameSide(side, other));
        if (stored && !stored.productId) {
          await tx.query("UPDATE kb.event_participant SET product_id = $2, mention_id = NULL WHERE id = $1", [stored.id, side.productId]);
          await tx.query("UPDATE kb.mention SET status = 'resolved', resolved_product_id = $2 WHERE id = $1", [stored.mentionId, side.productId]);
        }
      }
      await tx.query(`
        UPDATE kb.customer_event SET period = coalesce(period, $2), reason = coalesce(reason, $3), outcome = coalesce(outcome, $4)
        WHERE id = $1
      `, [eventId, event.period ?? null, event.reason ?? null, event.outcome ?? null]);
      await refreshKey(tx, eventId);
    } else {
      eventId = createId();
      await tx.query(`
        INSERT INTO kb.customer_event (id, customer, customer_domain, kind, period, reason, outcome, confirmation, dedup_key, recorded_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      `, [
        eventId, event.customer.name.trim(), hostOf(event.customer.domain), event.kind, event.period ?? null,
        event.reason ?? null, event.outcome ?? null, event.confirmation,
        dedupKey(customer, event.kind, sides, event.period), recordedAt,
      ]);
      for (const side of sides) {
        const mentionId = side.productId ? null : await saveMention(tx, side, evidence.map(({ id }) => id), createId);
        await tx.query(`
          INSERT INTO kb.event_participant (id, event_id, product_id, mention_id, name, role, recorded_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7)
        `, [createId(), eventId, side.productId, mentionId, side.name.trim(), side.role, recordedAt]);
      }
      if (event.confirmation !== "logo_only") {
        changes.push(...await signalCase(tx, event, event.kind, sides.map(({ productId: id }) => id).filter(Boolean),
          new Date(observedAt).toISOString(), createId));
      }
    }
    for (const item of evidence) {
      await tx.query(`
        INSERT INTO kb.event_evidence (event_id, evidence_id, check_attempt_id, recorded_at) VALUES ($1, $2, $3, $4)
        ON CONFLICT DO NOTHING
      `, [eventId, item.id, item.attemptId, recordedAt]);
    }
    accepted.push({ key: event.key, eventId, created: !known });
  }
  return { accepted, rejected, changes };
}

async function refreshKey(tx, eventId) {
  const { rows: [event] } = await tx.query("SELECT customer, customer_domain, kind, period FROM kb.customer_event WHERE id = $1", [eventId]);
  const sides = await storedParticipants(tx, eventId);
  const customer = event.customer_domain ?? normalizeName(event.customer);
  await tx.query("UPDATE kb.customer_event SET dedup_key = $2 WHERE id = $1", [eventId, dedupKey(customer, event.kind, sides, event.period)]);
}

// After a product is registered: event sides that were mentions with exactly its name now point to it.
export async function linkEventMentions(tx, productId) {
  const { rows: [product] } = await tx.query("SELECT name FROM kb.product WHERE id = $1", [productId]);
  const { rows: namesakes } = await tx.query(
    "SELECT count(*)::int AS n FROM kb.product WHERE lower(name) = lower($1) AND status <> 'merged'",
    [product.name],
  );
  if (namesakes[0].n !== 1) return [];
  const { rows } = await tx.query(`
    UPDATE kb.event_participant SET product_id = $1, mention_id = NULL
    WHERE mention_id IS NOT NULL AND lower(name) = lower($2)
    RETURNING event_id, mention_id
  `, [productId, product.name]);
  const { rows: mentions } = await tx.query(`
    UPDATE kb.mention SET status = 'resolved', resolved_product_id = $1
    WHERE context = 'customer event' AND status = 'unresolved' AND lower(name) = lower($2)
    RETURNING id
  `, [productId, product.name]);
  for (const eventId of new Set(rows.map(({ event_id: id }) => id))) await refreshKey(tx, eventId);
  return mentions.map(({ id }) => id);
}

// Independent confirmations of one event: reprints and mirrors share an origin and count once.
// Quotes from one page are one case; a reprint shares its origin with the original page.
export async function independentCases(db, eventId) {
  const { rows } = await db.query(`
    SELECT DISTINCT e.source_id, e.origin_key FROM kb.event_evidence x JOIN kb.evidence e ON e.id = x.evidence_id
    WHERE x.event_id = $1
  `, [eventId]);
  const parent = new Map();
  const find = (node) => {
    while (parent.get(node) !== node) node = parent.get(node);
    return node;
  };
  const join = (left, right) => parent.set(find(left), find(right));
  for (const { source_id: source, origin_key: origin } of rows) {
    for (const node of [`s:${source}`, `o:${origin}`]) if (!parent.has(node)) parent.set(node, node);
    join(`s:${source}`, `o:${origin}`);
  }
  return new Set([...parent.keys()].filter((node) => node.startsWith("s:")).map(find)).size;
}
