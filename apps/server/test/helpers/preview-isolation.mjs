import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { withWorkspace } from "../../src/db/workspace.mjs";
import { createPreviewServer } from "../../src/http/previews.mjs";
import { admissionConfig } from "../../src/ops/preview-admission.mjs";
import { processPreviewJob } from "../../src/ops/preview-worker.mjs";
import { decodeAccessToken, workspaceIdForSecret } from "../../src/preview/access.mjs";
import { readPreviewRun } from "../../src/preview/store.mjs";
import { exportRelease } from "../../src/release/export.mjs";
import { dumpSchema, markersOf } from "./pair-markers.mjs";
import { messagesClient, modelDouble, paidSettings } from "./pair-run.mjs";

export const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
export const address = "198.51.100.21";
export const addressKey = Buffer.alloc(32, 21);
export const limits = JSON.parse(await readFile(new URL("../fixtures/preview/limits.json", import.meta.url)));
const origin = "http://localhost";
export const fingerprint = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const marks = (id) => [...Object.values(markersOf(id)).map((mark) => mark.split(":")[0]), `isolation-material-[${id}]`];

export function scan(surfaces, forbidden) {
  return Object.entries(surfaces).flatMap(([surface, value]) => {
    const body = typeof value === "string" ? value : JSON.stringify(value);
    return forbidden.filter((needle) => body.includes(needle)).map(() => surface);
  });
}

export const sortedDump = async (pool, schema) => Object.fromEntries(
  Object.entries(await dumpSchema(pool, schema)).map(([name, rows]) => [name, rows.sort()]),
);
export const snapshot = (ws, id) => withWorkspace(ws, id, (db) => sortedDump(db, "ws"));
export const readRun = (ws, id) => withWorkspace(ws, id, readPreviewRun);

export async function localPreview(t, deps, logs, confirmations) {
  const server = createPreviewServer(deps, {
    origin, visitorAddress: () => address, log: (line) => logs.push(line),
    admission: admissionConfig({ addressKeys: [addressKey], dailyAddressLimit: 20 }),
    async verifyAntiBot(token) {
      if (token === "test-provider-error") throw new Error(marks("W_A")[0]);
      return { ok: true, fingerprint: createHash("sha256").update(token).digest("hex"), expiresAt: new Date(Date.now() + 60_000).toISOString() };
    },
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  await once(server, "listening");
  async function request(path, { accessToken, body } = {}) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/previews${path}`, {
      method: body === undefined ? "GET" : "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: {
        Origin: origin,
        ...(accessToken && { Authorization: `Bearer ${accessToken}` }),
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return {
      status: response.status, policy: response.headers.get("cache-control"),
      type: response.headers.get("content-type"), referrer: response.headers.get("referrer-policy"),
      retryAfter: response.headers.get("retry-after"), body: text ? JSON.parse(text) : null,
    };
  }
  async function create(label, domain) {
    const antiBotToken = `isolation-confirmation-${confirmations.length + 1}`;
    confirmations.push(antiBotToken);
    const response = await request("", { body: { domain, antiBotToken } });
    assert.equal(response.status, 202, label);
    const { previewId, accessToken } = response.body;
    return { label, previewId, accessToken, id: workspaceIdForSecret(decodeAccessToken(accessToken)) };
  }
  const get = (preview, route = "/status") => request(`/${preview.previewId}${route}`, preview);
  const choose = (preview, url) => request(`/${preview.previewId}/choice`, { ...preview, body: { url } });
  return { create, get, choose, request };
}

export function modelFor(requests, brief) {
  const answer = modelDouble([]);
  return { settings: paidSettings(), client: messagesClient(async ({ stage, input }) => {
    if (input.seller?.facts && input.candidate?.facts) {
      const keys = (predicate) => [input.seller, input.candidate].map(({ facts }) =>
        facts.find((fact) => fact.predicate === predicate).key);
      const jobKeys = keys("product.job");
      return { fit: "direct", buyerKeys: keys("product.buyer"), jobKeys, limitKeys: [],
        evidenceKeys: jobKeys, scenario: "A sales team identifies visiting companies." };
    }
    if (stage === "brief" && brief) return brief({ stage, input });
    return answer({ stage, input });
  }, requests) };
}

export async function advance(deps, preview, action, model) {
  const { rows: [job] } = await deps.ops.query(`
    SELECT id, run_after FROM ops.job
    WHERE workspace_id = $1 AND status = 'queued' AND payload->>'action' = $2
    ORDER BY run_after, id LIMIT 1
  `, [preview.id, action]);
  assert.ok(job, `${preview.label}: queued ${action}`);
  await delay(Math.max(0, +job.run_after - Date.now()));
  const now = () => new Date();
  const result = await processPreviewJob(deps, { limits, lookup, dailyCeiling: 20, budgetUsd: 20, model },
    { jobId: job.id, now });
  assert.equal(result.outcome, "advanced", `${preview.label}: ${action}`);
}

export async function exportedFiles(t, ws, id, now) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "preview-isolation-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, "release");
  await exportRelease(ws, id, target, { now });
  await assert.rejects(exportRelease(ws, id, join(process.cwd(), "preview-isolation-export"), { now }),
    { code: "export_inside_repository" });
  const entries = await readdir(target, { recursive: true, withFileTypes: true });
  const contents = await Promise.all(entries.filter((entry) => entry.isFile()).map(async (entry) =>
    [relative(target, join(entry.parentPath, entry.name)), await readFile(join(entry.parentPath, entry.name), "utf8")]));
  assert.ok(contents.length >= 3, "brief, document and cards were exported");
  return Object.fromEntries(contents);
}
