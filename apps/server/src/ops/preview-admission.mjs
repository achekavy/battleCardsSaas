import { createHmac } from "node:crypto";
import { withTransaction } from "../db/pool.mjs";
import { addressLimitKey } from "../http/visitor.mjs";

const fingerprintPattern = /^[0-9a-f]{64}$/;
// Advisory lock namespaces in use: migrate.mjs 1945319403, db/terms.mjs 1945319404,
// registry/lookup.mjs (hosts) 1945319405. Admission takes its own.
const advisoryNamespace = 1945319410;

function requireSecretKey(key, name) {
  if (!Buffer.isBuffer(key) || key.length < 32) throw new TypeError(`${name} must be at least 32 bytes`);
  return key;
}

/**
 * Admission settings. Without them the server does not accept new previews.
 * `addressKeys[0]` hashes new records; older keys stay listed until their records expire (24 hours).
 */
export function admissionConfig({ addressKeys, dailyAddressLimit }) {
  if (!Array.isArray(addressKeys) || addressKeys.length === 0 || addressKeys.length > 2) {
    throw new TypeError("One current and at most one previous address key are required");
  }
  addressKeys.forEach((key, index) => requireSecretKey(key, `Address key ${index}`));
  if (!Number.isSafeInteger(dailyAddressLimit) || dailyAddressLimit < 1) throw new TypeError("Invalid daily address limit");
  return Object.freeze({ addressKeys: [...addressKeys], dailyAddressLimit });
}

export function addressHashes(config, address) {
  // IPv6 visitors are limited per /64 block; IPv4 per address.
  const key = addressLimitKey(address);
  return config.addressKeys.map((secret) => createHmac("sha256", secret).update(key, "utf8").digest());
}

/**
 * One admission transaction as ops_worker:
 * lock the address fingerprint, count accepted requests of the last 24 hours under every listed key,
 * reserve the anti-bot confirmation, record the acceptance and run `enqueue(client)` for the initial job.
 * Any failure rolls everything back, so a refused or failed request leaves no record and no job.
 *
 * Result: { status: "admitted", job } | { status: "rate_limited" } | { status: "replayed" }.
 * `replayed` means the confirmation is already used or has expired by the database clock.
 * `now` replaces the database clock in tests only.
 */
export async function admitPreview(pool, config, { address, confirmation }, enqueue, { now = null } = {}) {
  if (!config?.addressKeys) throw new TypeError("Admission is not configured");
  if (!confirmation?.ok || !fingerprintPattern.test(confirmation.fingerprint ?? "")) {
    throw new TypeError("A verified anti-bot confirmation is required");
  }
  const expiresAt = new Date(confirmation.expiresAt);
  if (Number.isNaN(expiresAt.getTime())) throw new TypeError("Invalid confirmation expiry");
  if (typeof enqueue !== "function") throw new TypeError("An initial job writer is required");
  const hashes = addressHashes(config, address);
  const at = now === null ? null : new Date(now).toISOString();

  return withTransaction(pool, async (client) => {
    const { rows: [{ current }] } = await client.query(
      "SELECT coalesce($1::timestamptz, clock_timestamp()) AS current",
      [at],
    );
    // A confirmation that expired before this transaction could be replayed once its row looks stale.
    if (expiresAt <= current) return { status: "replayed" };
    // Lock the fingerprint under every listed key in one order: during a rolling key change
    // processes with either key first still queue on a shared lock.
    const lockKeys = [...new Set(hashes.map((hash) => hash.readInt32BE(0)))].sort((a, b) => a - b);
    for (const key of lockKeys) {
      await client.query("SELECT pg_catalog.pg_advisory_xact_lock($1, $2)", [advisoryNamespace, key]);
    }
    const { rows: [{ accepted }] } = await client.query(`
      SELECT count(*)::int AS accepted FROM ops.preview_admission
      WHERE address_hash = ANY($1::bytea[]) AND accepted_at > $2::timestamptz - interval '24 hours'
    `, [hashes, current]);
    if (accepted >= config.dailyAddressLimit) return { status: "rate_limited" };

    const { rowCount: reserved } = await client.query(`
      INSERT INTO ops.preview_confirmation (fingerprint, expires_at) VALUES ($1, $2)
      ON CONFLICT (fingerprint) DO UPDATE SET expires_at = EXCLUDED.expires_at
      WHERE ops.preview_confirmation.expires_at <= $3
    `, [Buffer.from(confirmation.fingerprint, "hex"), expiresAt, current]);
    if (reserved !== 1) return { status: "replayed" };

    await client.query(
      "INSERT INTO ops.preview_admission (address_hash, accepted_at) VALUES ($1, $2)",
      [hashes[0], current],
    );
    const job = await enqueue(client);
    return { status: "admitted", job };
  });
}

/** Physical cleanup; expired rows already have no effect on admission. */
export async function cleanAdmission(pool, { now = null } = {}) {
  const at = now === null ? null : new Date(now).toISOString();
  return withTransaction(pool, async (client) => {
    const { rows: [{ current }] } = await client.query(
      "SELECT coalesce($1::timestamptz, clock_timestamp()) AS current",
      [at],
    );
    const admissions = await client.query(
      "DELETE FROM ops.preview_admission WHERE accepted_at <= $1::timestamptz - interval '24 hours'",
      [current],
    );
    const confirmations = await client.query("DELETE FROM ops.preview_confirmation WHERE expires_at <= $1", [current]);
    const starts = await client.query(
      "DELETE FROM ops.preview_daily_start WHERE utc_day < ($1::timestamptz AT TIME ZONE 'UTC')::date",
      [current],
    );
    return { admissions: admissions.rowCount, confirmations: confirmations.rowCount, dailyStarts: starts.rowCount };
  });
}
