import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import type { RenewalOutcome } from "../accounts/credentialHealth";
import { readKiroStore, resolveKiroQuotaAuth } from "./kiroStore";
import { seedKiroStore } from "./kiroStoreFixture";

/**
 * The Kiro sign-in the credits reading sends (the captain's ask: each Kiro
 * account's credits, renewed only through kiro-cli, never logged). The
 * store is laid out as kiro-cli 3.10 writes it (kiroStoreFixture.ts).
 */
const NOW = Date.parse("2026-12-09T02:45:00Z");
const PROFILE = "arn:aws:codewhisperer:us-east-1:123456789012:profile/EXAMPLEPROFILE";
const now = () => NOW;

function signedIn(expiresAt: string): string {
  const root = scratchDir("kiro-store-");
  seedKiroStore(root, { accessToken: "saved-access", expiresAt, profileArn: PROFILE });
  return root;
}

describe("readKiroStore", () => {
  it("reads the access token, its expiry and the profile kiro-cli saved", () => {
    const root = signedIn("2026-12-09T03:37:45.279034297Z");
    expect(readKiroStore(root)).toEqual({
      state: "present",
      accessToken: "saved-access",
      expiresAt: Date.parse("2026-12-09T03:37:45.279Z"),
      profileArn: PROFILE,
    });
  });

  it("reads no sign-in as signed out, and a store it cannot read as unreadable", () => {
    expect(readKiroStore(scratchDir("kiro-store-"))).toEqual({ state: "absent" });
    const signedOut = scratchDir("kiro-store-");
    seedKiroStore(signedOut, undefined);
    expect(readKiroStore(signedOut)).toEqual({ state: "absent" });
    const broken = scratchDir("kiro-store-");
    mkdirSync(join(broken, "kiro-cli"));
    writeFileSync(join(broken, "kiro-cli", "data.sqlite3"), "not a database");
    expect(readKiroStore(broken)).toEqual({ state: "unreadable" });
  });

  it("reads a store kiro-cli is writing as unreadable, never as signed out", () => {
    const root = signedIn("2026-12-09T03:00:00Z");
    const writer = new Database(join(root, "kiro-cli", "data.sqlite3"));
    try {
      writer.exec("BEGIN EXCLUSIVE");
      expect(readKiroStore(root)).toEqual({ state: "unreadable" });
    } finally {
      writer.close();
    }
  });
});

describe("resolveKiroQuotaAuth", () => {
  it("sends a saved access with time left, renewing nothing", async () => {
    const renew = vi.fn(async (): Promise<RenewalOutcome> => ({ outcome: "renewed" }));
    const resolved = await resolveKiroQuotaAuth(signedIn("2026-12-09T03:00:00Z"), renew, now);
    expect(resolved).toEqual({
      managed: { apiKey: "saved-access", usingOAuth: true, profileArn: PROFILE },
    });
    expect(renew).not.toHaveBeenCalled();
  });

  it("renews an access about to run out through the account's own client, then sends the renewed one", async () => {
    const root = signedIn("2026-12-09T02:45:30Z");
    const renew = vi.fn(async (): Promise<RenewalOutcome> => {
      // What kiro-cli does on `whoami`: the same store, a new access.
      seedKiroStore(root, {
        accessToken: "renewed-access",
        expiresAt: "2026-12-09T03:45:00Z",
        profileArn: PROFILE,
      });
      return { outcome: "renewed" };
    });
    const resolved = await resolveKiroQuotaAuth(root, renew, now);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(resolved.managed?.apiKey).toBe("renewed-access");
  });

  it("sends an access the renewal left expired to no one, and says how the renewal ended", async () => {
    const renew = vi.fn(async (): Promise<RenewalOutcome> => ({ outcome: "unchanged" }));
    const resolved = await resolveKiroQuotaAuth(signedIn("2026-12-09T01:58:00Z"), renew, now);
    expect(resolved).toEqual({
      unresolved: { status: "unavailable", windows: [], reason: "renewal_unchanged" },
    });
  });

  it("still sends an access the renewal left alone while it has not expired", async () => {
    const renew = vi.fn(async (): Promise<RenewalOutcome> => ({ outcome: "unchanged" }));
    const resolved = await resolveKiroQuotaAuth(signedIn("2026-12-09T02:45:40Z"), renew, now);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(resolved.managed?.apiKey).toBe("saved-access");
  });

  it("renews nothing for a signed-out account", async () => {
    const root = scratchDir("kiro-store-");
    seedKiroStore(root, undefined);
    const renew = vi.fn(async (): Promise<RenewalOutcome> => ({ outcome: "renewed" }));
    expect(await resolveKiroQuotaAuth(root, renew, now)).toEqual({});
    expect(renew).not.toHaveBeenCalled();
  });
});
