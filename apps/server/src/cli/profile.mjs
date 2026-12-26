#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createPool } from "../db/pool.mjs";
import { enqueueJob } from "../ops/jobs.mjs";
import { summarizeUsage } from "../ops/usage.mjs";
import { processNextJob } from "../ops/worker.mjs";
import { profileSnapshot } from "../profile/snapshot.mjs";
import { traceEvidence } from "../profile/trace.mjs";
import { lookupUrl, requestProduct } from "../registry/lookup.mjs";

const usage = `Usage: profile <command> [options]
  add <url>                      find or research one product by its address
  show <productId> [--as-of D]   profile snapshot on a date (default today)
  research <productId> [--sections 2,4]
  question <productId> <questionId...>
  recheck <productId> <sourceId...>
  history <productId>            registry decisions and fact changes, no API key needed
  trace <evidenceId>             where one piece of evidence came from
  work                           process queued jobs
Options: --live --max-searches N --max-fetches N --minutes N --as-of YYYY-MM-DD`;

function budgetFrom(values, now) {
  return {
    maxSearches: Number(values["max-searches"] ?? 5),
    maxFetches: Number(values["max-fetches"] ?? 20),
    deadline: new Date(now.getTime() + Number(values.minutes ?? 30) * 60_000).toISOString(),
  };
}

// Process jobs until the queue has nothing ready, or something stops the work.
async function work(deps, limit = 10) {
  const steps = [];
  for (let index = 0; index < limit; index += 1) {
    const step = await processNextJob(deps);
    if (step.state === "idle") break;
    steps.push(step);
    if (step.state !== "done" && step.state !== "recovered") break;
  }
  return steps;
}

async function snapshotOrExplain(deps, productId, asOf) {
  const snapshot = await profileSnapshot(deps.kb, productId, asOf);
  return { state: "profile", snapshot };
}

export async function runCommand(argv, deps) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      live: { type: "boolean", default: false }, sections: { type: "string" }, "as-of": { type: "string" },
      "max-searches": { type: "string" }, "max-fetches": { type: "string" }, minutes: { type: "string" },
    },
  });
  const [command, ...args] = positionals;
  const now = (deps.now ?? (() => new Date()))();
  const today = values["as-of"] ?? now.toISOString().slice(0, 10);
  const config = { ...deps.config, live: values.live };
  const workDeps = { ...deps, config };
  const createId = deps.createId ?? randomUUID;
  const enqueue = async (task) => {
    const job = await enqueueJob(deps.ops, { ...task, taskId: createId(), budget: budgetFrom(values, now), priority: "interactive" },
      { reason: task.mode === "question" ? "question" : "initial", now });
    const steps = values.live ? await work(workDeps) : [];
    return { state: values.live ? "worked" : "queued", jobId: job.id, steps };
  };

  switch (command) {
    case "add": {
      const [url] = args;
      if (!url) throw new TypeError(usage);
      let found = await requestProduct({ kb: deps.kb, ops: deps.ops }, url, {
        lookup: deps.lookup, taskId: createId(), budget: budgetFrom(values, now), priority: "interactive", reason: "initial", now,
      });
      if (found.state === "candidates") return { state: "needs_choice", candidates: found.candidates };
      if (found.state === "found") return snapshotOrExplain(deps, found.productId, today);
      if (!values.live) return { state: "queued", jobId: found.jobId, reason: "Run with --live and a model, limits and tariff to research." };
      const steps = await work(workDeps);
      // After identify, each waiting address is resolved again on its own path.
      found = await lookupUrl(deps.kb, url);
      if (found.state === "found") return { ...(await snapshotOrExplain(deps, found.productId, today)), steps };
      return { state: found.state, ...(found.candidates && { candidates: found.candidates }), steps };
    }
    case "show":
      return snapshotOrExplain(deps, args[0], today);
    case "research": {
      const sections = values.sections ? values.sections.split(",").map(Number) : [1, 2, 3, 4, 5, 6, 7, 8];
      return enqueue({ mode: "research", productId: args[0], sections });
    }
    case "question":
      return enqueue({ mode: "question", productId: args[0], questionIds: args.slice(1) });
    case "recheck": {
      const { rows } = await deps.kb.query("SELECT id, url FROM kb.source WHERE id = ANY($1) ORDER BY id", [args.slice(1)]);
      if (rows.length !== args.length - 1) throw new TypeError("Unknown source");
      return enqueue({ mode: "recheck", productId: args[0], sources: rows.map(({ id, url }) => ({ sourceId: id, url })) });
    }
    case "history": {
      const { rows: decisions } = await deps.kb.query(`
        SELECT kind, product_ids, evidence_ids, decided_at, reason FROM kb.identity_decision WHERE $1 = ANY(product_ids) ORDER BY decided_at, id
      `, [args[0]]);
      const { rows: changes } = await deps.kb.query(`
        SELECT id, kind, claim_id, section, predicate, detected_at FROM kb.fact_change WHERE product_id = $1 ORDER BY detected_at, id
      `, [args[0]]);
      const spending = deps.ops ? await summarizeUsage(deps.ops, { productId: args[0] }) : null;
      return { state: "history", decisions, changes, spending };
    }
    case "trace":
      return { state: "trace", trace: await traceEvidence(deps.kb, args[0]) };
    case "work":
      return { state: "worked", steps: await work(workDeps) };
    default:
      throw new TypeError(usage);
  }
}

function connection(role) {
  return createPool(role, {
    host: process.env.PGHOST, port: Number(process.env.PGPORT ?? 5432), database: process.env.PGDATABASE,
    ...(process.env[`PGPASSWORD_${role.toUpperCase()}`] && { password: process.env[`PGPASSWORD_${role.toUpperCase()}`] }),
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const kb = connection("kb_writer");
  const ops = connection("ops_worker");
  try {
    let client;
    const config = {};
    if (argv.includes("--live")) {
      const { default: Anthropic } = await import("@anthropic-ai/sdk");
      client = new Anthropic({ maxRetries: 0 });
      config.model = process.env.PROFILE_MODEL;
      config.maxTokens = Number(process.env.PROFILE_MAX_TOKENS);
      config.tariff = process.env.PROFILE_TARIFF_FILE ? JSON.parse(readFileSync(process.env.PROFILE_TARIFF_FILE, "utf8")) : undefined;
    }
    const result = await runCommand(argv, { kb, ops, client, config });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    await Promise.all([kb.end(), ops.end()]);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
