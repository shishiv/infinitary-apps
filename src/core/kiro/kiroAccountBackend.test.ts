import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { KiroAccountBackend, type KiroCommand } from "./kiroAccountBackend";
import { seedKiroStore } from "./kiroStoreFixture";

const ref = (dir: string) => ({ providerId: "kiro", accountId: "a1", dir });

describe("KiroAccountBackend", () => {
  it("keeps the vendor root as the binding and exposes only identity and models", async () => {
    const dir = scratchDir("kiro-account-");
    const seen: string[][] = [];
    const run: KiroCommand = async (args) => {
      seen.push([...args]);
      if (args[0] === "auth" && args[1] === "login")
        return JSON.stringify({ email: "person@example.test" });
      if (args[0] === "models")
        return JSON.stringify({ models: [{ id: "kiro-chat", name: "Kiro Chat" }] });
      return JSON.stringify({ email: "person@example.test" });
    };
    const backend = new KiroAccountBackend({ run });
    await backend.login({
      ...ref(dir),
      type: "oauth",
      bridge: { notify() {}, prompt: async () => "", openExternal: async () => {} },
    });
    expect(backend.binding(ref(dir))).toEqual({ via: "kiro-root", rootDir: dir });
    expect(backend.models("a1")).toEqual([{ id: "kiro-chat", name: "Kiro Chat" }]);
    expect((await backend.status(ref(dir))).identity).toEqual({ label: "person@example.test" });
    expect(seen).toEqual([
      ["auth", "login"],
      ["models", "--json"],
      ["auth", "status", "--json"],
    ]);
  });

  it("does not treat an unreachable vendor command as sign-out", async () => {
    const dir = scratchDir("kiro-account-");
    const backend = new KiroAccountBackend({
      run: async () => {
        throw new Error("network unavailable");
      },
    });
    await expect(backend.health(ref(dir))).resolves.toMatchObject({
      state: "degraded",
      reason: "unavailable",
    });
  });

  it("maps a vendor refusal to an unsigned account and supports renewal", async () => {
    const dir = scratchDir("kiro-account-");
    const backend = new KiroAccountBackend({
      run: async (args) => {
        if (args[1] === "renew") throw new Error("not signed in");
        if (args[1] === "status") throw new Error("not signed in");
        return JSON.stringify({});
      },
    });
    await expect(backend.health(ref(dir))).resolves.toEqual({ state: "unsigned" });
    await expect(backend.renew(ref(dir), "proactive")).resolves.toEqual({
      outcome: "no_credential",
    });
  });

  // The captain's ask for the credits reading: an expired access is renewed
  // only by kiro-cli, through `whoami` in the account's own folder.
  it("renews through kiro-cli whoami in the account's folder, counting only a saved access that moved forward", async () => {
    const dir = scratchDir("kiro-account-");
    seedKiroStore(dir, { accessToken: "old-access", expiresAt: "2026-12-09T01:58:00Z" });
    const seen: { args: string[]; root: string }[] = [];
    const backend = new KiroAccountBackend({
      run: async (args, root) => {
        seen.push({ args: [...args], root });
        // kiro-cli renews the expired access before it answers.
        seedKiroStore(root, { accessToken: "new-access", expiresAt: "2026-12-09T03:45:00Z" });
        return "";
      },
    });
    await expect(backend.renew(ref(dir), "proactive")).resolves.toEqual({ outcome: "renewed" });
    expect(seen).toEqual([{ args: ["whoami"], root: dir }]);
  });

  it("says a whoami that renewed nothing is unchanged, and one that failed is failed", async () => {
    const dir = scratchDir("kiro-account-");
    seedKiroStore(dir, { accessToken: "old-access", expiresAt: "2026-12-09T01:58:00Z" });
    const quiet = new KiroAccountBackend({ run: async () => "" });
    await expect(quiet.renew(ref(dir), "proactive")).resolves.toEqual({ outcome: "unchanged" });
    const failing = new KiroAccountBackend({
      run: async () => {
        throw new Error("network unavailable");
      },
    });
    await expect(failing.renew(ref(dir), "proactive")).resolves.toEqual({ outcome: "failed" });
  });
});
