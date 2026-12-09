import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { REFRESH_TOKEN_LAPSED } from "@shared/credentialHealth";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  seedAccountAuth,
  seedAccountRegistry,
  seedAccountStore,
} from "../../../tests/e2e/accountFixtures";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { absentKeychain } from "../host";
import { KiroAccountBackend } from "../kiro/kiroAccountBackend";
import { seedKiroStore } from "../kiro/kiroStoreFixture";
import { PiAccountBackend } from "../pi/piAccountBackend";
import type { QuotaHttp } from "../quota/http";
import { createOwnAccounts } from "./ownAccounts";

// INF-8661 part 10: the home and a computer that runs work build their own
// sign-ins with one function, differing only in whether macOS may ask, so the
// same facts read the same on both. INF-560, the captain's answer: "let the
// row say sign in again when the token has lapsed".
const KIMI = "acct_kimi_lapsed";
const KIRO = "acct_kiro";
const KIRO_PROFILE = "arn:aws:codewhisperer:us-east-1:123456789012:profile/EXAMPLEPROFILE";

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const stop of stops.splice(0)) await stop();
});

/** Kimi Code's sign-in server, refusing the stored refresh token as a lapsed one. */
async function refusingSignInServer(): Promise<{ url: string; refreshes: () => number }> {
  let refreshes = 0;
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      if (request.url === "/api/oauth/token") refreshes += 1;
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "invalid_grant" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stops.push(() => new Promise((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, refreshes: () => refreshes };
}

/** A Kimi Code sign-in stored with an access token long expired, as Pi writes one. */
function seedLapsedKimi(dataDir: string): void {
  seedAccountStore(dataDir, "kimi-coding", KIMI);
  seedAccountAuth(dataDir, "kimi-coding", KIMI, {
    "kimi-coding": {
      type: "oauth",
      access: "kimi-old-token",
      refresh: "stub-refresh",
      expires: Date.parse("2026-08-02T00:00:00Z"),
    },
  });
  seedAccountRegistry(dataDir, [
    {
      id: KIMI,
      providerId: "kimi-coding",
      kind: "subscription_oauth",
      label: "Personal",
      enabled: true,
      createdAt: Date.parse("2026-08-01T00:00:00Z"),
    },
  ]);
}

describe.each([
  { computer: "the home", mayAsk: true },
  { computer: "a computer that runs work", mayAsk: false },
])("$computer's own sign-ins", ({ mayAsk }) => {
  it("say sign in again for a Pi account whose refresh token the provider refused, never asking its meter", async () => {
    const signIn = await refusingSignInServer();
    vi.stubEnv("KIMI_CODE_OAUTH_HOST", signIn.url);
    vi.stubEnv("PI_OFFLINE", "1");
    const dataDir = scratchDir("own-accounts-");
    seedLapsedKimi(dataDir);
    const meter: string[] = [];
    const http: QuotaHttp = async (url) => {
      meter.push(url);
      return { status: 500, json: {} };
    };
    // Building the account's runtime starts Pi's catalog refresh, which reads
    // auth.json under its lock after the reading returns; the test ends once
    // it settles so nothing writes into the folder as it is removed.
    let catalogRefreshed!: () => void;
    const settled = new Promise<void>((resolve) => {
      catalogRefreshed = resolve;
    });
    const own = createOwnAccounts({
      paths: { accountsDir: join(dataDir, "accounts") },
      store: {
        pi: new PiAccountBackend({
          modelsPath: join(dataDir, "pi-base", "models.json"),
          onCatalogRefreshed: catalogRefreshed,
        }),
        backends: [],
        packaged: false,
        claudeConfigDir: () => join(dataDir, "claude"),
        rail: "home",
      },
      claude: {
        access: async () => undefined,
        keychain: absentKeychain,
        mayAsk,
      },
    });

    const { snapshot } = await own.allowance.sensor({ http })("test");

    expect(snapshot.providers.find((row) => row.accountId === KIMI)).toMatchObject({
      status: "auth_required",
      reason: REFRESH_TOKEN_LAPSED,
      windows: [],
    });
    expect(signIn.refreshes()).toBeGreaterThan(0);
    expect(meter).toEqual([]);
    await settled;
  });

  // The captain's ask: each Kiro account's credits, read with the sign-in
  // kiro-cli keeps in that account's own folder and renewed only by kiro-cli.
  it("read a Kiro account's credits with its own folder's sign-in, renewed through kiro-cli first when it expired", async () => {
    const dataDir = scratchDir("own-accounts-");
    const root = join(dataDir, "accounts", "kiro", KIRO);
    seedAccountStore(dataDir, "kiro", KIRO);
    seedKiroStore(root, {
      accessToken: "expired-access",
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
      profileArn: KIRO_PROFILE,
    });
    seedAccountRegistry(dataDir, [
      {
        id: KIRO,
        providerId: "kiro",
        kind: "subscription_oauth",
        label: "Work",
        enabled: true,
        createdAt: Date.parse("2026-12-01T00:00:00Z"),
      },
    ]);
    const whoami: string[] = [];
    const kiro = new KiroAccountBackend({
      run: async (args, folder) => {
        if (args[0] !== "whoami") return "";
        whoami.push(folder);
        seedKiroStore(folder, {
          accessToken: "renewed-access",
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          profileArn: KIRO_PROFILE,
        });
        return "";
      },
    });
    const asked: { url: URL; authorization: string | undefined }[] = [];
    const http: QuotaHttp = async (url, init) => {
      asked.push({ url: new URL(url), authorization: init.headers?.Authorization });
      return {
        status: 200,
        json: {
          nextDateReset: 1798761600,
          subscriptionInfo: { subscriptionTitle: "KIRO POWER" },
          usageBreakdownList: [
            {
              resourceType: "CREDIT",
              currentUsageWithPrecision: 0,
              usageLimitWithPrecision: 10000,
            },
          ],
        },
      };
    };
    const own = createOwnAccounts({
      paths: { accountsDir: join(dataDir, "accounts") },
      store: {
        pi: new PiAccountBackend({ modelsPath: join(dataDir, "pi-base", "models.json") }),
        backends: [kiro],
        packaged: false,
        claudeConfigDir: () => join(dataDir, "claude"),
        rail: "home",
      },
      claude: { access: async () => undefined, keychain: absentKeychain, mayAsk },
    });

    const { snapshot } = await own.allowance.sensor({ http })("test");

    expect(whoami).toEqual([root]);
    expect(
      asked.map(({ url, authorization }) => ({
        profileArn: url.searchParams.get("profileArn"),
        authorization,
      })),
    ).toEqual([{ profileArn: KIRO_PROFILE, authorization: "Bearer renewed-access" }]);
    const row = snapshot.providers.find((provider) => provider.accountId === KIRO);
    expect(row).toMatchObject({ provider: "kiro", status: "ok", plan: "KIRO POWER" });
    expect(row?.windows.map((window) => window.id)).toEqual(["monthly"]);
  });
});
