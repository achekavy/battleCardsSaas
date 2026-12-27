#!/usr/bin/env node
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createPool } from "../db/pool.mjs";
import { createPreviewServer } from "../http/previews.mjs";
import { previewTick } from "../ops/preview-tick.mjs";
import { runPreviewWorker } from "../ops/preview-worker.mjs";
import { validateTariff } from "../ops/usage.mjs";
import { integer, previewHttpConfig, previewWorkConfig, required } from "../preview/config.mjs";

const roles = {
  ops: "ops_worker",
  ws: "ws_worker",
  kb: "kb_writer",
  impact: "impact_reader",
};
const connections = new Map([["serve", ["ops", "ws"]], ["work", Object.keys(roles)], ["tick", ["ops"]]]);

function connectionConfig(env, name) {
  const host = required(env, "PGHOST");
  const local = host.startsWith("/");
  const passwordKey = `PGPASSWORD_${name.toUpperCase()}`;
  return {
    host, port: integer(env, "PGPORT", 1, 65535), database: required(env, "PGDATABASE"),
    max: integer(env, "PREVIEW_POOL_SIZE", 3, 50),
    connectionTimeoutMillis: 5_000,
    options: "-c search_path=pg_catalog",
    ...(!local && { ssl: { rejectUnauthorized: true }, password: required(env, passwordKey) }),
    ...(local && env[passwordKey] && { password: env[passwordKey] }),
  };
}

async function modelSettings(env, prefix) {
  const tariff = validateTariff(JSON.parse(await readFile(required(env, `${prefix}_TARIFF_FILE`), "utf8")));
  if (tariff.effectiveOn > new Date().toISOString().slice(0, 10)) throw new TypeError("Tariff is not effective");
  return { model: required(env, `${prefix}_MODEL`), maxTokens: integer(env, `${prefix}_MAX_TOKENS`, 1), tariff };
}

async function modelAdapters(env) {
  const key = required(env, "ANTHROPIC_API_KEY");
  const model = {
    ...await modelSettings(env, "PREVIEW_PRIVATE"),
    timeoutMs: integer(env, "PREVIEW_PRIVATE_TIMEOUT_MS", 1),
  };
  const collector = { ...await modelSettings(env, "PREVIEW_COLLECTOR"), live: true };
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const client = new Anthropic({ apiKey: key, maxRetries: 0, logLevel: "off" });
  return { model: { client, settings: model }, collector: { client, settings: collector } };
}

export async function runPreviewCommand(args, { env = process.env, signal, adapters = {}, ready = () => {}, log = () => {} } = {}) {
  const [command, ...flags] = args;
  const names = connections.get(command);
  const live = flags.length === 1 && flags[0] === "--live";
  if (!names || (flags.length && (!live || command === "tick"))) throw new TypeError("Invalid preview command");
  // Ordinary CLI execution requires an explicit switch. Tests inject both
  // external transports directly without reading any provider credentials.
  if ((command === "serve" && !live && !adapters.verifyAntiBot)
      || (command === "work" && !live && (!adapters.model || !adapters.collector))) {
    throw new TypeError("Preview transport is disabled");
  }
  const config = command === "serve" ? previewHttpConfig(env, adapters)
    : command === "work" ? { ...previewWorkConfig(env), ...(live ? await modelAdapters(env) : adapters) } : {};
  const configs = names.map((name) => [name, connectionConfig(env, roles[name])]);
  const deps = Object.fromEntries(configs.map(([name, options]) => [name, createPool(roles[name], options)]));
  try {
    for (const [name, pool] of Object.entries(deps)) {
      pool.on("error", () => log("preview_database_unavailable"));
      const { rows: [role] } = await pool.query("SELECT session_user, current_user");
      if (role.session_user !== roles[name] || role.current_user !== roles[name]) throw new Error("Unexpected database role");
    }
    if (command === "tick") return await previewTick(deps, config);
    if (signal?.aborted) return;
    if (command === "work") {
      ready();
      return await runPreviewWorker(deps, config, { signal, log });
    }

    const server = createPreviewServer(deps, { ...config, log });
    const stop = () => server.close();
    signal?.addEventListener("abort", stop, { once: true });
    try {
      const listening = once(server, "listening");
      const closed = once(server, "close");
      // On a bind failure both event promises reject.
      closed.catch(() => {});
      server.listen(config.port, config.host);
      await listening;
      ready(server.address());
      await closed;
    } finally {
      signal?.removeEventListener("abort", stop);
      if (server.listening) await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await Promise.all(Object.values(deps).map((pool) => pool.end()));
  }
}

async function main() {
  const shutdown = new AbortController();
  for (const name of ["SIGTERM", "SIGINT"]) process.once(name, () => shutdown.abort());
  const result = await runPreviewCommand(process.argv.slice(2), {
    signal: shutdown.signal,
    ready: () => process.stdout.write("preview_ready\n"),
    log: (event) => process.stderr.write(`${event}\n`),
  });
  if (result) process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    process.stderr.write("preview_command_failed\n");
    process.exitCode = 1;
  });
}
