import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { promisify } from "node:util";
import type {
  AccountBackend,
  AccountBinding,
  AccountLoginRequest,
  AccountRef,
  AccountStatus,
  LogoutOutcome,
} from "../accounts/accountBackend";
import { statusFromHealth } from "../accounts/accountBackend";
import type { CredentialHealth, RenewalOutcome, RenewReason } from "../accounts/credentialHealth";
import { hostEnv } from "../hostEnv";
import { readKiroStore } from "./kiroStore";

const execFileAsync = promisify(execFile);
export const KIRO_PROVIDER_ID = "kiro";
/**
 * A renewal goes over the network; one that stalls past this is stopped, so
 * it never holds up the allowance reading of every other account.
 */
const RENEW_TIME_LIMIT_MS = 60_000;

export type KiroModel = { id: string; name?: string };
export type KiroCommand = (
  args: readonly string[],
  root: string,
  timeoutMs?: number,
) => Promise<string>;

export type KiroAccountBackendOptions = {
  command?: string;
  run?: KiroCommand;
  env?: () => NodeJS.ProcessEnv;
};

type KiroIdentity = { label?: string; plan?: string; organization?: string };
type KiroProbe = { identity?: KiroIdentity; models?: KiroModel[]; expiresAt?: number };

/**
 * Runs Kiro with an account-specific vendor data root. The backend keeps the
 * root location and parses public command results; credential files remain
 * owned and written by Kiro, and a renewal compares only their saved expiry
 * before and after (kiroStore.ts).
 */
export class KiroAccountBackend implements AccountBackend {
  readonly id = "kiro" as const;
  private readonly command: string;
  private readonly runCommand: KiroCommand;
  private readonly env: () => NodeJS.ProcessEnv;
  private readonly probes = new Map<string, KiroProbe>();

  constructor(options: KiroAccountBackendOptions = {}) {
    this.command = options.command ?? "kiro-cli";
    this.env = options.env ?? (() => hostEnv());
    this.runCommand = options.run ?? ((args, root, timeoutMs) => this.run(args, root, timeoutMs));
  }

  authTypes(providerId: string): ("oauth" | "api_key")[] {
    return providerId === KIRO_PROVIDER_ID ? ["oauth"] : [];
  }

  async login(request: AccountLoginRequest): Promise<void> {
    if (request.providerId !== KIRO_PROVIDER_ID || request.type !== "oauth")
      throw new Error("This provider uses its own sign-in.");
    mkdirSync(request.dir, { recursive: true, mode: 0o700 });
    const output = await this.runCommand(["auth", "login"], request.dir);
    const probe = parseProbe(output);
    this.probes.set(request.accountId, probe);
    await this.discoverModels(request);
  }

  async logout(account: AccountRef): Promise<LogoutOutcome | undefined> {
    try {
      await this.runCommand(["auth", "logout"], account.dir);
      this.probes.delete(account.accountId);
      return { login: "signed-out" };
    } catch {
      return { login: "not-signed-out" };
    }
  }

  async health(account: AccountRef): Promise<CredentialHealth> {
    try {
      const probe = parseProbe(await this.runCommand(["auth", "status", "--json"], account.dir));
      this.probes.set(account.accountId, probe);
      return {
        state: "healthy",
        authType: "oauth",
        ...(probe.identity ? { identity: probe.identity } : {}),
        ...(probe.expiresAt !== undefined ? { expiresAt: probe.expiresAt } : {}),
      };
    } catch (error) {
      if (isUnsigned(error)) return { state: "unsigned" };
      return { state: "degraded", reason: "unavailable" };
    }
  }

  async renew(account: AccountRef, _reason: RenewReason): Promise<RenewalOutcome> {
    const before = readKiroStore(account.dir);
    if (before.state === "absent") return { outcome: "no_credential" };
    if (before.state === "unreadable") return { outcome: "unreadable" };
    // `whoami` answers from the saved sign-in, and kiro-cli renews an expired
    // access before it does; only the saved expiry moving forward is a
    // renewal, whatever the command printed.
    const answered = await this.runCommand(["whoami"], account.dir, RENEW_TIME_LIMIT_MS).then(
      () => true,
      () => false,
    );
    const after = readKiroStore(account.dir);
    if (after.state === "absent") return { outcome: "no_credential" };
    if (after.state === "unreadable") return { outcome: "unreadable" };
    if ((after.expiresAt ?? 0) > (before.expiresAt ?? 0)) return { outcome: "renewed" };
    return { outcome: answered ? "unchanged" : "failed" };
  }

  async status(account: AccountRef): Promise<AccountStatus> {
    return statusFromHealth(await this.health(account));
  }

  binding(account: AccountRef): AccountBinding {
    return { via: "kiro-root", rootDir: account.dir };
  }

  async discoverModels(account: AccountRef): Promise<KiroModel[]> {
    try {
      const probe = parseProbe(await this.runCommand(["models", "--json"], account.dir));
      const previous = this.probes.get(account.accountId);
      const merged = { ...previous, ...probe };
      this.probes.set(account.accountId, merged);
      return merged.models ?? [];
    } catch {
      return this.probes.get(account.accountId)?.models ?? [];
    }
  }

  models(accountId: string): KiroModel[] {
    return [...(this.probes.get(accountId)?.models ?? [])];
  }

  forget(accountId: string): void {
    this.probes.delete(accountId);
  }

  private async run(args: readonly string[], root: string, timeoutMs?: number): Promise<string> {
    const { stdout } = await execFileAsync(this.command, [...args], {
      env: { ...this.env(), XDG_DATA_HOME: root },
      maxBuffer: 256 * 1024,
      ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
    });
    return stdout;
  }
}

function parseProbe(output: string): KiroProbe {
  if (!output.trim()) return {};
  const value: unknown = JSON.parse(output);
  if (!value || typeof value !== "object") throw new Error("Kiro returned an invalid response.");
  const record = value as Record<string, unknown>;
  const identityValue = record.identity ?? record.user;
  const identity =
    identityValue && typeof identityValue === "object"
      ? pickIdentity(identityValue as Record<string, unknown>)
      : pickIdentity(record);
  const modelsValue = record.models;
  const models = Array.isArray(modelsValue)
    ? modelsValue.flatMap((entry) => {
        if (typeof entry === "string") return [{ id: entry }];
        if (
          !entry ||
          typeof entry !== "object" ||
          typeof (entry as { id?: unknown }).id !== "string"
        )
          return [];
        const item = entry as { id: string; name?: unknown };
        return [{ id: item.id, ...(typeof item.name === "string" ? { name: item.name } : {}) }];
      })
    : undefined;
  const expiresAt = typeof record.expiresAt === "number" ? record.expiresAt : undefined;
  return {
    ...(identity ? { identity } : {}),
    ...(models ? { models } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

function pickIdentity(record: Record<string, unknown>): KiroIdentity | undefined {
  const identity = {
    ...(typeof record.label === "string" ? { label: record.label } : {}),
    ...(typeof record.email === "string" ? { label: record.email } : {}),
    ...(typeof record.plan === "string" ? { plan: record.plan } : {}),
    ...(typeof record.organization === "string" ? { organization: record.organization } : {}),
  };
  return Object.keys(identity).length ? identity : undefined;
}

function isUnsigned(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /not signed in|unauthori[sz]ed|no credential|signed out/i.test(message);
}
