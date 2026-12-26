#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { realpath, readFile } from "node:fs/promises";
import { relative, isAbsolute, sep } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { createPool } from "../db/pool.mjs";
import { withWorkspace } from "../db/workspace.mjs";
import { traceFragment } from "../materials/history.mjs";
import { dispatchPending } from "../ops/dispatch.mjs";
import { processPairJob } from "../ops/pair-worker.mjs";
import { cleanRebuildJobs } from "../ops/rebuild.mjs";
import { saveUsage } from "../ops/usage.mjs";
import { callPairStage, createBudget } from "../pair/messages.mjs";
import { prepareComparison } from "../pair/request.mjs";
import { runComparisons } from "../pair/run.mjs";
import { exportRelease } from "../release/export.mjs";
import { readRelease } from "../release/read.mjs";
import { TOPICS } from "../pair/situations.mjs";

const commands = new Map([["create", 1], ["build", 2], ["work", 0], ["show", 1], ["trace", 4], ["export", 2]]);
const fail = (code) => { throw Object.assign(new Error(code), { code }); };

async function contextFile(path) {
  if (!path) return {};
  const absolute = await realpath(path);
  const repo = await realpath(fileURLToPath(new URL("../../../../", import.meta.url)));
  const rel = relative(repo, absolute);
  if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)) fail("context_inside_repository");
  const input = JSON.parse(await readFile(absolute, "utf8"));
  if (input === null || typeof input !== "object" || Array.isArray(input)) fail("invalid_context");
  return input;
}

export async function runPairCommand(argv, deps) {
  const { values, positionals: [command, ...args] } = parseArgs({
    args: argv, allowPositionals: true,
    options: { live: { type: "boolean" }, context: { type: "string" }, "first-card-only": { type: "boolean" } },
  });
  if (commands.get(command) !== args.length) fail("invalid_command");
  const [first, second, third, fourth] = args;
  const now = deps.now ?? (() => new Date());
  switch (command) {
    case "create": {
      const id = randomUUID();
      await withWorkspace(deps.ws, id, async (client) => {
        const product = await client.query("SELECT id FROM kb.product WHERE id = $1 AND status = 'active'", [first]);
        if (!product.rowCount) fail("product_unavailable");
        await client.query("INSERT INTO ws.workspace (id,workspace_id,kind,name) VALUES ($1,$1,'company',$1)", [id]);
        await client.query("INSERT INTO ws.sales_context (workspace_id,seller_product_id) VALUES ($1,$2)", [id, first]);
      });
      return { workspaceId: id };
    }
    case "build": {
      const input = {
        competitor: { kind: "product", productId: second }, context: await contextFile(values.context),
        ...(values["first-card-only"] && { scope: { brief: true, document: true, firstCardOnly: true, topics: [...TOPICS] } }),
      };
      if (!values.live) {
        const { request } = await prepareComparison(deps.ws, first, { ...input, asOf: now().toISOString().slice(0, 10) });
        return { state: "planned", competitorKey: request.competitor.key };
      }
      const call = deps.makeCall?.(first);
      if (!call) fail("not_configured");
      return runComparisons(deps, first, [input], { operationKey: randomUUID(), call, now, questionBudget: deps.questionBudget });
    }
    case "work": {
      const dispatched = await dispatchPending(deps, { now: now() });
      const cleaned = await cleanRebuildJobs(deps.ops);
      if (!values.live) return { dispatched: dispatched.length, cleaned };
      if (!deps.makeCall) fail("not_configured");
      const worked = [];
      for (;;) {
        const result = await processPairJob(deps, { makeCall: deps.makeCall, questionBudget: deps.questionBudget, now });
        if (result.state === "idle") return { dispatched: dispatched.length, cleaned, worked };
        worked.push(result);
        if (result.state === "failed" || result.state === "lost") return { dispatched: dispatched.length, cleaned, worked };
      }
    }
    case "show": {
      const release = await readRelease(deps.ws, first, { now: now() });
      const gaps = await withWorkspace(deps.ws, first, async (client) => (await client.query(`
        SELECT c.key, g.topic, g.feature, g.reason
        FROM ws.topic_gap g JOIN ws.competitor c ON (c.workspace_id,c.id) = (g.workspace_id,g.competitor_id)
        WHERE g.workspace_id = $1 AND g.resolved_at IS NULL ORDER BY c.key,g.topic,g.id
      `, [first])).rows);
      return { n: release.n, createdAt: release.createdAt, competitors: release.competitors.map(({ key, state, reason }) => ({ key, state, reason })), gaps };
    }
    case "trace":
      if (!/^[1-9][0-9]*$/.test(second) || !Number.isSafeInteger(Number(second))) fail("invalid_release");
      return traceFragment(deps.ws, first, Number(second), third, fourth);
    case "export":
      return exportRelease(deps.ws, first, second, { now: now() });
  }
}

function connection(role) {
  return createPool(role, {
    host: process.env.PGHOST, port: Number(process.env.PGPORT ?? 5432), database: process.env.PGDATABASE,
    ...(process.env[`PGPASSWORD_${role.toUpperCase()}`] && { password: process.env[`PGPASSWORD_${role.toUpperCase()}`] }),
  });
}

async function main(argv) {
  const deps = { ws: connection("ws_worker"), kb: connection("kb_writer"), impact: connection("impact_reader"), ops: connection("ops_worker") };
  try {
    if (argv.includes("--live")) {
      const { default: Anthropic } = await import("@anthropic-ai/sdk");
      const client = new Anthropic({ maxRetries: 0 });
      const settings = {
        model: process.env.PAIR_MODEL, maxTokens: Number(process.env.PAIR_MAX_TOKENS), timeoutMs: Number(process.env.PAIR_TIMEOUT_MS),
        tariff: process.env.PAIR_TARIFF_FILE && JSON.parse(readFileSync(process.env.PAIR_TARIFF_FILE, "utf8")),
      };
      const budget = createBudget(Number(process.env.PAIR_BUDGET_USD));
      deps.makeCall = (workspaceId, jobId) => async (args) => (await callPairStage({
        ...args, workspaceId, jobId, client, settings, budget,
        onUsage: ({ callId, record }) => saveUsage(deps.ops, callId, record),
      })).value;
      if (process.env.PAIR_QUESTION_MAX_FETCHES) {
        deps.questionBudget = {
          maxSearches: Number(process.env.PAIR_QUESTION_MAX_SEARCHES ?? 0),
          maxFetches: Number(process.env.PAIR_QUESTION_MAX_FETCHES),
          deadline: new Date(Date.now() + 30 * 60_000).toISOString(),
        };
      }
    }
    const result = await runPairCommand(argv, deps);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    await Promise.all(Object.values(deps).filter((value) => typeof value?.end === "function").map((pool) => pool.end()));
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error.code ?? "pair_command_failed"}\n`);
    process.exitCode = 1;
  });
}
