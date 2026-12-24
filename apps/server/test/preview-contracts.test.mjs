import assert from "node:assert/strict";
import test from "node:test";
import {
  validatePreviewChoice,
  validatePreviewContract,
  validatePreviewCreated,
  validatePreviewRequest,
  validatePreviewStatus,
} from "../src/contracts/preview.mjs";

const previewId = "6f1c2a7e-4b1d-4c55-9a1e-2f0d3c4b5a69";
const product = { name: "Snitcher", url: "https://www.snitcher.com/" };
const partialReason = "The review found no public terms for automation.";

function card(slug, topic = "summary", extra = {}) {
  return {
    id: `${slug}.${topic}.main`,
    topic,
    title: "\"Why not just use them?\"",
    leadSays: [
      "We already use them",
      "They look cheaper",
      "Why switch?",
      "They have more integrations",
      "Our team knows them",
    ],
    say: "Both identify companies on your site; the difference is how fast leads reach your CRM.",
    points: ["Point one with a source", "Point two with a source"],
    ask: "How do your reps get the visitor list today?",
    sources: [
      { url: "https://www.snitcher.com/pricing", checkedAt: "2026-12-24", kind: "public" },
      { url: `https://www.${slug}.com/pricing`, checkedAt: "2026-12-20", kind: "public" },
    ],
    ...extra,
  };
}

function competitor(key, state = "researching", extra = {}) {
  const base = {
    key,
    name: key,
    url: `https://www.${key}.com/`,
    kind: "product",
    why: "Buyers compared both tools in a public case study.",
    hypothesis: false,
    state,
    cards: state === "ready" ? [card(key)] : [],
  };
  if (state === "not_ready") base.reason = "Pricing for automation is not public.";
  return { ...base, ...extra };
}

function status(state, extra = {}) {
  return {
    previewId,
    state,
    competitors: [],
    reserve: [],
    reasons: [],
    timings: {},
    ...extra,
  };
}

const ready3 = ["leadfeeder", "rb2b", "warmly"].map((key) => competitor(key, "ready"));

function partial(competitors, extra = {}) {
  return status("partial", { product, competitors, reasons: [partialReason], ...extra });
}

function rejectsAt(validate, value, path) {
  assert.throws(() => validate(value), (error) => {
    assert.equal(error.name, "ContractError");
    assert.ok(
      error.issues.some((issue) => issue.path === path),
      `expected an issue at ${path}, got ${JSON.stringify(error.issues)}`,
    );
    return true;
  });
}

test("all eight states validate with the required arrays", () => {
  const valid = [
    status("identifying"),
    status("deferred", { reasons: ["New domains over today's limit are researched after 02:00 UTC."] }),
    status("needs_choice", { choice: [product, { name: "Snitcher API", url: "https://www.snitcher.com/api" }] }),
    status("searching", { product }),
    status("building", { product, competitors: [competitor("leadfeeder")] }),
    partial([competitor("leadfeeder", "ready"), competitor("rb2b", "not_ready")], {
      reasons: ["Only two confirmed alternatives were found."],
      timings: { firstCardMs: 41_000 },
    }),
    status("done", { product, competitors: ready3, timings: { firstCardMs: 40_000, threeCompetitorsMs: 95_000, completeMs: 600_000 } }),
    status("failed", { reasons: ["The site could not be reached."] }),
    status("failed", { product, competitors: [competitor("leadfeeder", "not_ready")], reasons: ["No proven comparison."] }),
  ];
  for (const message of valid) assert.equal(validatePreviewStatus(message), message);
});

test("deferred, partial and failed explain why the result is unavailable or incomplete", () => {
  rejectsAt(validatePreviewStatus, status("deferred"), "/reasons");
  rejectsAt(validatePreviewStatus, partial([ready3[0]], { reasons: [] }), "/reasons");
  rejectsAt(validatePreviewStatus, status("failed"), "/reasons");
  rejectsAt(validatePreviewStatus, status("failed", { reasons: [" \t"] }), "/reasons/0");
});

test("a completed checklist can leave a partial result and withdrawn cards keep their recorded timings", () => {
  const incomplete = partial(ready3, {
    timings: { firstCardMs: 40_000, threeCompetitorsMs: 95_000, completeMs: 600_000 },
  });
  assert.equal(validatePreviewStatus(incomplete), incomplete);

  const withdrawn = status("failed", {
    product,
    competitors: [competitor("leadfeeder", "not_ready")],
    reasons: ["The evidence for the comparison no longer applies."],
    timings: { firstCardMs: 40_000 },
  });
  assert.equal(validatePreviewStatus(withdrawn), withdrawn);
});

test("status requires every array and the timings object even when empty", () => {
  for (const field of ["competitors", "reserve", "reasons", "timings"]) {
    const message = status("identifying");
    delete message[field];
    rejectsAt(validatePreviewStatus, message, `/${field}`);
  }
  rejectsAt(validatePreviewStatus, status("identifying", { reasons: [""] }), "/reasons/0");
});

test("choice belongs only to needs_choice and product appears only after identification", () => {
  rejectsAt(validatePreviewStatus, status("needs_choice"), "/choice");
  rejectsAt(validatePreviewStatus, status("needs_choice", { choice: [] }), "/choice");
  rejectsAt(validatePreviewStatus, status("searching", { product, choice: [product] }), "/choice");
  rejectsAt(validatePreviewStatus, status("identifying", { product }), "/product");
  rejectsAt(validatePreviewStatus, status("deferred", { product }), "/product");
  rejectsAt(validatePreviewStatus, status("searching"), "/product");
  rejectsAt(validatePreviewStatus, status("needs_choice", { choice: [{ name: "X", url: "ftp://x.com/" }] }), "/choice/0/url");
});

test("cards appear only for ready products in partial or done", () => {
  rejectsAt(validatePreviewStatus, status("building", { product, competitors: [competitor("leadfeeder", "ready")] }), "/competitors/0/state");
  rejectsAt(
    validatePreviewStatus,
    status("failed", { product, competitors: [ready3[0]], reasons: ["No proven comparison."] }),
    "/competitors/0/state",
  );
  rejectsAt(validatePreviewStatus, partial([competitor("leadfeeder")]), "/competitors");
  rejectsAt(validatePreviewStatus, status("done", { product, competitors: ready3.slice(0, 2) }), "/competitors");
  rejectsAt(
    validatePreviewStatus,
    partial([competitor("leadfeeder", "ready", { cards: [] })]),
    "/competitors/0/cards",
  );
  rejectsAt(
    validatePreviewStatus,
    partial([ready3[0], competitor("rb2b", "researching", { cards: [card("rb2b")] })]),
    "/competitors/1/cards",
  );
  const unavailable = competitor("rb2b", "not_ready");
  delete unavailable.reason;
  rejectsAt(validatePreviewStatus, partial([ready3[0], unavailable]), "/competitors/1/reason");
  rejectsAt(validatePreviewStatus, partial([ready3[0], { ...unavailable, reason: "  " }]), "/competitors/1/reason");
});

test("unconfirmed products have no cards and objections have no cards or URL", () => {
  const hypothesis = competitor("leadfeeder", "ready", { hypothesis: true });
  const unconfirmed = competitor("example", "researching", { hypothesis: true });
  assert.ok(validatePreviewStatus(partial([ready3[0], unconfirmed])));
  rejectsAt(validatePreviewStatus, partial([ready3[1], hypothesis]), "/competitors/1/state");
  rejectsAt(validatePreviewStatus, status("done", { product, competitors: [...ready3.slice(1), hypothesis] }), "/competitors");

  const build = {
    key: "build",
    name: "Build it in-house",
    kind: "build",
    why: "Engineering teams may script reverse IP lookups.",
    hypothesis: true,
    state: "not_ready",
    reason: "An objection context, not a product.",
    cards: [],
  };
  assert.ok(validatePreviewStatus(status("searching", { product, competitors: [build] })));
  rejectsAt(validatePreviewStatus, status("searching", { product, competitors: [{ ...build, url: "https://example.com/" }] }), "/competitors/0/url");
  rejectsAt(validatePreviewStatus, status("searching", { product, competitors: [{ ...build, kind: "status_quo", state: "researching" }] }), "/competitors/0/state");
  rejectsAt(
    validatePreviewStatus,
    partial([ready3[1], { ...build, state: "ready", cards: [card("build")] }]),
    "/competitors/1/state",
  );
});

test("cards follow the generator Card schema with public sources only", () => {
  const withCard = (value) => partial([competitor("leadfeeder", "ready", { cards: [value] })]);
  assert.ok(validatePreviewStatus(withCard(card("leadfeeder", "feature", { feature: "crm-sync" }))));
  rejectsAt(validatePreviewStatus, withCard(card("leadfeeder", "pricing")), "/competitors/0/cards/0/topic");
  rejectsAt(validatePreviewStatus, withCard(card("leadfeeder", "feature")), "/competitors/0/cards/0/feature");
  rejectsAt(validatePreviewStatus, withCard({ ...card("leadfeeder"), sources: [] }), "/competitors/0/cards/0/sources");
  rejectsAt(
    validatePreviewStatus,
    withCard({ ...card("leadfeeder"), sources: [{ url: "https://example.com/", checkedAt: "2026-12-24", kind: "private" }] }),
    "/competitors/0/cards/0/sources/0/kind",
  );
  rejectsAt(validatePreviewStatus, withCard({ ...card("leadfeeder"), draft: true }), "/competitors/0/cards/0/draft");
  rejectsAt(validatePreviewStatus, withCard({ ...card("leadfeeder"), points: ["Only one"] }), "/competitors/0/cards/0/points");
});

test("status rejects workspace IDs and service fields at any depth", () => {
  const base = partial([ready3[0]]);
  rejectsAt(validatePreviewStatus, { ...base, workspaceId: "w1" }, "/workspaceId");
  rejectsAt(validatePreviewStatus, { ...base, product: { ...product, productId: "p1" } }, "/product/productId");
  rejectsAt(validatePreviewStatus, { ...base, competitors: [{ ...base.competitors[0], workspaceId: "w1" }] }, "/competitors/0/workspaceId");
  rejectsAt(validatePreviewStatus, { ...base, competitors: [{ ...base.competitors[0], rank: 1 }] }, "/competitors/0/rank");
  rejectsAt(
    validatePreviewStatus,
    { ...base, competitors: [{ ...base.competitors[0], cards: [{ ...card("leadfeeder"), versionId: "v1" }] }] },
    "/competitors/0/cards/0/versionId",
  );
  rejectsAt(validatePreviewStatus, { ...base, reserve: [{ name: "Albacross", when: "EU buyers", jobId: "j1" }] }, "/reserve/0/jobId");
  rejectsAt(validatePreviewStatus, { ...base, timings: { firstCardMs: 1, startedAt: "2026-12-24T10:00:00Z" } }, "/timings/startedAt");
});

test("timings are optional non-negative integer milliseconds", () => {
  rejectsAt(validatePreviewStatus, status("identifying", { timings: { firstCardMs: -1 } }), "/timings/firstCardMs");
  rejectsAt(validatePreviewStatus, status("identifying", { timings: { completeMs: 1.5 } }), "/timings/completeMs");
  rejectsAt(validatePreviewStatus, status("identifying", { timings: { completeMs: "10" } }), "/timings/completeMs");
  rejectsAt(validatePreviewStatus, status("done", { product, competitors: ready3, timings: { firstCardMs: 50, threeCompetitorsMs: 40 } }), "/timings/threeCompetitorsMs");
  const message = status("done", { product, competitors: ready3, timings: { threeCompetitorsMs: 40 } });
  assert.equal(validatePreviewStatus(message), message);
});

test("status keeps competitor keys and card IDs unique and at most four products", () => {
  rejectsAt(validatePreviewStatus, status("done", { product, competitors: [...ready3, competitor("rb2b")] }), "/competitors/3/key");
  const sameCard = competitor("rb2b", "ready", { cards: [card("leadfeeder")] });
  rejectsAt(validatePreviewStatus, partial([ready3[0], sameCard]), "/competitors/1/cards/0/id");
  const five = ["a", "b", "c", "d", "e"].map((key) => competitor(key));
  rejectsAt(validatePreviewStatus, status("building", { product, competitors: five }), "/competitors");
  assert.ok(validatePreviewStatus(status("building", { product, competitors: five.slice(0, 4) })));
  assert.ok(validatePreviewStatus(status("building", {
    product,
    competitors: [...five.slice(0, 4), { key: "status-quo", name: "Keep the current process", kind: "status_quo", why: "Reps check the CRM manually.", hypothesis: true, state: "not_ready", reason: "Objection context.", cards: [] }],
  })));
  rejectsAt(validatePreviewStatus, status("searching", { product, reserve: [{ name: "Albacross" }] }), "/reserve/0/when");
});

test("request accepts only a domain and an anti-bot token", () => {
  const request = { domain: "snitcher.com", antiBotToken: "0.abcDEF-123_x" };
  assert.equal(validatePreviewRequest(request), request);
  assert.ok(validatePreviewRequest({ domain: "https://www.snitcher.com/pricing", antiBotToken: "t" }));
  rejectsAt(validatePreviewRequest, { domain: "snitcher.com" }, "/antiBotToken");
  rejectsAt(validatePreviewRequest, { ...request, antiBotToken: "" }, "/antiBotToken");
  rejectsAt(validatePreviewRequest, { ...request, verified: true }, "/verified");
  rejectsAt(validatePreviewRequest, { ...request, workspaceId: "w1" }, "/workspaceId");
  rejectsAt(validatePreviewRequest, { ...request, domain: "snitcher .com" }, "/domain");
  rejectsAt(validatePreviewRequest, { ...request, domain: "" }, "/domain");
  rejectsAt(validatePreviewRequest, { ...request, domain: "a".repeat(2049) }, "/domain");
  rejectsAt(validatePreviewRequest, { ...request, domain: 42 }, "/domain");
});

test("created response carries a UUID and a canonical 32-byte base64url token", () => {
  const accessToken = Buffer.alloc(32, 7).toString("base64url");
  assert.equal(accessToken.length, 43);
  assert.ok(validatePreviewCreated({ previewId, accessToken }));
  rejectsAt(validatePreviewCreated, { previewId, accessToken: `${accessToken}=` }, "/accessToken");
  rejectsAt(validatePreviewCreated, { previewId, accessToken: `${accessToken.slice(0, 42)}B` }, "/accessToken");
  rejectsAt(validatePreviewCreated, { previewId, accessToken: accessToken.slice(1) }, "/accessToken");
  rejectsAt(validatePreviewCreated, { previewId: "preview-1", accessToken }, "/previewId");
  rejectsAt(validatePreviewCreated, { previewId, accessToken, workspaceId: "w1" }, "/workspaceId");
});

test("choice is one absolute HTTP(S) URL", () => {
  assert.ok(validatePreviewChoice({ url: "https://www.snitcher.com/api" }));
  rejectsAt(validatePreviewChoice, { url: "javascript:alert(1)" }, "/url");
  rejectsAt(validatePreviewChoice, { url: "snitcher.com" }, "/url");
  rejectsAt(validatePreviewChoice, { url: `https://x.com/${"a".repeat(2048)}` }, "/url");
  rejectsAt(validatePreviewChoice, { url: "https://www.snitcher.com/", name: "Snitcher" }, "/name");
  assert.throws(() => validatePreviewContract("PreviewSecret", {}), /Unknown contract/);
});
