import { isIP } from "node:net";
import { admissionConfig } from "../ops/preview-admission.mjs";
import { createAntiBotVerifier } from "../http/anti-bot.mjs";
import { createVisitorResolver } from "../http/visitor.mjs";
import { checkLimits } from "./budgets.mjs";

export function required(env, key) {
  const value = env[key];
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`Missing ${key}`);
  return value;
}

export function integer(env, key, min, max = Number.MAX_SAFE_INTEGER) {
  const value = required(env, key);
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new TypeError(`Invalid ${key}`);
  }
  return number;
}

function addressKey(value) {
  if (!/^(?:[a-f0-9]{2}){32,}$/i.test(value)) throw new TypeError("Invalid preview address key");
  return Buffer.from(value, "hex");
}

export function previewHttpConfig(env, { verifyAntiBot } = {}) {
  const origin = new URL(required(env, "PREVIEW_ORIGIN"));
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  if (origin.origin !== env.PREVIEW_ORIGIN || (origin.protocol !== "https:" && !(local && origin.protocol === "http:"))) {
    throw new TypeError("Invalid preview origin");
  }
  const host = env.PREVIEW_BIND ?? "127.0.0.1";
  if (!["127.0.0.1", "::1"].includes(host)) throw new TypeError("Preview must bind to loopback");
  const trustedProxies = env.PREVIEW_TRUSTED_PROXIES?.split(",").map((proxy) => proxy.trim()) ?? [];
  if ((!local && !trustedProxies.length) || trustedProxies.some((proxy) => !isIP(proxy))) {
    throw new TypeError("Configure the preview proxy address");
  }
  const addressKeys = [addressKey(required(env, "PREVIEW_ADDRESS_KEY"))];
  if (env.PREVIEW_PREVIOUS_ADDRESS_KEY) addressKeys.push(addressKey(env.PREVIEW_PREVIOUS_ADDRESS_KEY));
  return {
    host, port: integer(env, "PREVIEW_PORT", 1, 65535),
    origin: origin.origin,
    visitorAddress: createVisitorResolver({ trustedProxies, addressHeader: env.PREVIEW_ADDRESS_HEADER }),
    verifyAntiBot: verifyAntiBot ?? createAntiBotVerifier({
      secret: required(env, "PREVIEW_ANTIBOT_SECRET"), hostname: origin.hostname,
    }),
    admission: admissionConfig({ addressKeys, dailyAddressLimit: integer(env, "PREVIEW_ADDRESS_LIMIT", 1) }),
  };
}

export function previewWorkConfig(env) {
  const limits = checkLimits(JSON.parse(required(env, "PREVIEW_WORK_LIMITS")));
  const amount = required(env, "PREVIEW_BUDGET_USD");
  const budgetUsd = Number(amount);
  if (!/^\d+(?:\.\d+)?$/.test(amount) || !Number.isFinite(budgetUsd)) throw new TypeError("Invalid preview budget");
  return { limits, budgetUsd, dailyCeiling: integer(env, "PREVIEW_DAILY_CEILING", 0) };
}
