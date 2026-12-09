import { existsSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { RenewalOutcome } from "../accounts/credentialHealth";
import type { ManagedAuth } from "../quota/auth";
import { asRecord, asString } from "../quota/json";
import type { ProviderOutcome } from "../quota/outcome";

/** Where kiro-cli keeps an account's sign-in, under the data folder it runs with (`XDG_DATA_HOME`). */
function kiroStorePath(root: string): string {
  return join(root, "kiro-cli", "data.sqlite3");
}

/**
 * One read of a Kiro account's own store, which kiro-cli alone writes. The
 * access token is kept for the one request that needs it, and never written
 * or logged.
 */
export type KiroStoreRead =
  | { state: "present"; accessToken: string; expiresAt?: number; profileArn?: string }
  | { state: "absent" }
  | { state: "unreadable" };

const TOKEN_KEY = "kirocli:odic:token";
const PROFILE_KEY = "api.codewhisperer.profile";

export function readKiroStore(root: string): KiroStoreRead {
  const path = kiroStorePath(root);
  if (!existsSync(path)) return { state: "absent" };
  let db: Database.Database | undefined;
  try {
    // kiro-cli writes this file, its chats included, and this read runs on
    // the main thread: a store busy with a write is not waited on, and is
    // read again on the next tick.
    db = new Database(path, { readonly: true, fileMustExist: true, timeout: 0 });
    // i18n-exempt: SQL, never shown
    const saved = db.prepare("select value from auth_kv where key = ?").pluck().get(TOKEN_KEY);
    if (saved === undefined) return { state: "absent" };
    const token = asRecord(parsed(saved));
    const accessToken = asString(token?.access_token);
    if (!token || !accessToken) return { state: "unreadable" };
    const expiresAt = Date.parse(asString(token.expires_at) ?? "");
    // i18n-exempt: SQL, never shown
    const profile = db.prepare("select value from state where key = ?").pluck().get(PROFILE_KEY);
    const profileArn = asString(asRecord(parsed(profile))?.arn);
    return {
      state: "present",
      accessToken,
      ...(Number.isFinite(expiresAt) ? { expiresAt } : {}),
      ...(profileArn ? { profileArn } : {}),
    };
  } catch {
    return { state: "unreadable" };
  } finally {
    db?.close();
  }
}

/** A saved value's JSON: kiro-cli saves it as text, and its `state` table declares blobs. */
function parsed(value: unknown): unknown {
  if (typeof value === "string") return JSON.parse(value);
  if (value instanceof Uint8Array) return JSON.parse(Buffer.from(value).toString("utf8"));
  return undefined;
}

/** A saved access with less than this left is renewed before it is sent. */
const KIRO_RENEW_AHEAD_MS = 60_000;

/**
 * A Kiro account's credential for its credits reading. Kiro's meter refuses
 * a token it does not take with a 403, which renews nothing (docs/quota.md),
 * so an access about to run out is renewed first by the account's own
 * client (`renew`: `KiroAccountBackend.renew`, through the vault), and only
 * an unexpired one is sent.
 */
export async function resolveKiroQuotaAuth(
  root: string,
  renew: () => Promise<RenewalOutcome>,
  now: () => number,
): Promise<{ managed?: ManagedAuth; unresolved?: ProviderOutcome }> {
  let read = readKiroStore(root);
  if (read.state === "present" && msLeft(read, now()) < KIRO_RENEW_AHEAD_MS) {
    const renewal = await renew();
    read = readKiroStore(root);
    if (read.state === "present" && msLeft(read, now()) <= 0) {
      return {
        unresolved: { status: "unavailable", windows: [], reason: `renewal_${renewal.outcome}` },
      };
    }
  }
  if (read.state !== "present") return {};
  return {
    managed: {
      apiKey: read.accessToken,
      usingOAuth: true,
      ...(read.profileArn ? { profileArn: read.profileArn } : {}),
    },
  };
}

function msLeft(read: { expiresAt?: number }, now: number): number {
  return read.expiresAt === undefined ? Number.POSITIVE_INFINITY : read.expiresAt - now;
}
