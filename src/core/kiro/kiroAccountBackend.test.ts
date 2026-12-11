import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as m from "@shared/i18n/messages.generated";
import type { AuthNotice, AuthPromptView } from "@shared/providers";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { KiroAccountBackend, type KiroCommand } from "./kiroAccountBackend";
import { seedKiroStore } from "./kiroStoreFixture";

const ref = (dir: string, accountId = "a1") => ({ providerId: "kiro", accountId, dir });

// What kiro-cli 3.10.2 prints, read on firstmate-ec2 on 11/12/2026.
const WHOAMI_SIGNED_IN = `${JSON.stringify({
  accountType: "IamIdentityCenter",
  startUrl: "https://d-0000000000.awsapps.com/start",
  region: "us-east-1",
  email: "person@example.test",
})}\n\nProfile:\nKiroProfile-us-east-1\narn:aws:codewhisperer:us-east-1:000000000000:profile/EXAMPLE\n\n`;
const LIST_MODELS = `${JSON.stringify({
  models: [
    {
      model_name: "auto",
      description: "Models chosen by task for optimal usage and consistent quality",
      model_id: "auto",
      context_window_tokens: 1000000,
      rate_multiplier: 1.0,
      rate_unit: "Credit",
    },
    {
      model_name: "claude-sonnet-5.5",
      description: "Claude Sonnet 5.5 model with 1M context window",
      model_id: "claude-sonnet-5.5",
      context_window_tokens: 1000000,
      rate_multiplier: 1.3,
      rate_unit: "Credit",
    },
  ],
  default_model: "claude-sonnet-5.5",
})}\n`;
const DEVICE_CODE =
  "\nConfirm the following code in the browser\nCode: NLVB-HDXT\n\nOpen this URL: https://view.awsapps.com/start/#/device?user_code=NLVB-HDXT\n";

/** kiro-cli's own refusal in a folder with no sign-in: `{"account":null}` on stdout, exit 1. */
function signedOut(): Error {
  return Object.assign(new Error("Command failed: kiro-cli whoami --format json"), {
    code: 1,
    stdout: '{"account":null}\n',
    stderr: "",
  });
}

function bridge(answers: string[]) {
  const prompts: AuthPromptView[] = [];
  const notices: AuthNotice[] = [];
  const opened: string[] = [];
  return {
    prompts,
    notices,
    opened,
    bridge: {
      prompt: async (prompt: AuthPromptView) => {
        prompts.push(prompt);
        return answers.shift() ?? "";
      },
      notify: (notice: AuthNotice) => notices.push(notice),
      openExternal: async (url: string) => {
        opened.push(url);
      },
    },
  };
}

describe("KiroAccountBackend", () => {
  it("signs an IAM Identity Center account in with kiro-cli's device sign-in, showing its code, then reads who it is and its models", async () => {
    const dir = scratchDir("kiro-account-");
    const seen: string[][] = [];
    const run: KiroCommand = async (args, _root, options) => {
      seen.push([...args]);
      if (args[0] === "login") {
        options?.onStdout?.(DEVICE_CODE);
        return DEVICE_CODE;
      }
      if (args[0] === "whoami") return WHOAMI_SIGNED_IN;
      if (args[0] === "chat") return LIST_MODELS;
      throw new Error(`unexpected ${args.join(" ")}`);
    };
    const backend = new KiroAccountBackend({ run });
    const person = bridge(["pro", " https://d-0000000000.awsapps.com/start ", "US-EAST-1"]);
    await backend.login({ ...ref(dir), type: "oauth", bridge: person.bridge });

    expect(person.prompts.map((prompt) => prompt.message)).toEqual([
      m.kiroSignInHow(),
      m.kiroSignInStartUrl(),
      m.kiroSignInRegion(),
    ]);
    expect(seen).toEqual([
      [
        "login",
        "--use-device-flow",
        "--license",
        "pro",
        "--identity-provider",
        "https://d-0000000000.awsapps.com/start",
        "--region",
        "us-east-1",
      ],
      ["whoami", "--format", "json"],
      ["chat", "--list-models", "--format", "json"],
    ]);
    expect(person.notices).toEqual([
      expect.objectContaining({
        kind: "device_code",
        userCode: "NLVB-HDXT",
        url: "https://view.awsapps.com/start/#/device?user_code=NLVB-HDXT",
      }),
    ]);
    expect(person.opened).toEqual(["https://view.awsapps.com/start/#/device?user_code=NLVB-HDXT"]);
    expect(backend.binding(ref(dir))).toEqual({ via: "kiro-root", rootDir: dir });
    expect(backend.models("a1")).toEqual([{ id: "auto" }, { id: "claude-sonnet-5.5" }]);
    expect((await backend.status(ref(dir))).identity).toEqual({ label: "person@example.test" });
  });

  it("starts an Identity Center sign-in from another Kiro account's start URL and region", async () => {
    const dir = scratchDir("kiro-account-");
    const other = scratchDir("kiro-account-");
    const backend = new KiroAccountBackend({
      run: async (args, root) => {
        if (args[0] === "whoami") {
          if (root === other) return WHOAMI_SIGNED_IN;
          throw signedOut();
        }
        return "";
      },
    });
    const person = bridge(["pro", "https://d-0000000000.awsapps.com/start", "us-east-1"]);
    await backend.login({
      ...ref(dir),
      type: "oauth",
      bridge: person.bridge,
      relatedAccounts: [ref(other, "a2")],
    });
    expect(person.prompts.slice(1).map((prompt) => prompt.value)).toEqual([
      "https://d-0000000000.awsapps.com/start",
      "us-east-1",
    ]);
  });

  it("signs a Builder ID in without asking where, and signs a folder's old sign-in out first, as kiro-cli refuses a second", async () => {
    const dir = scratchDir("kiro-account-");
    seedKiroStore(dir, { accessToken: "refused-access", expiresAt: "2026-12-09T01:58:00Z" });
    const seen: string[][] = [];
    const backend = new KiroAccountBackend({
      run: async (args) => {
        seen.push([...args]);
        return args[0] === "whoami" ? WHOAMI_SIGNED_IN : "";
      },
    });
    await backend.login({
      ...ref(dir),
      type: "oauth",
      bridge: bridge(["free"]).bridge,
      again: true,
    });
    expect(seen.slice(0, 2)).toEqual([
      ["logout"],
      ["login", "--use-device-flow", "--license", "free"],
    ]);
  });

  it("refuses a start URL or region it cannot pass on, before kiro-cli runs", async () => {
    const dir = scratchDir("kiro-account-");
    const seen: string[][] = [];
    const backend = new KiroAccountBackend({
      run: async (args) => {
        seen.push([...args]);
        return "";
      },
    });
    const login = (answers: string[]) =>
      backend.login({ ...ref(dir), type: "oauth", bridge: bridge(answers).bridge });
    await expect(login(["pro", "d-0000000000.awsapps.com/start"])).rejects.toThrow(
      m.kiroSignInStartUrlInvalid(),
    );
    await expect(login(["pro", "https://d-0000000000.awsapps.com/start", "east"])).rejects.toThrow(
      m.kiroSignInRegionInvalid(),
    );
    await expect(login(["other"])).rejects.toThrow(m.kiroSignInChoose());
    expect(seen).toEqual([]);
  });

  it("says a sign-in kiro-cli did not finish in the app's words", async () => {
    const dir = scratchDir("kiro-account-");
    const backend = new KiroAccountBackend({
      run: async (args) => {
        if (args[0] === "login") throw new Error("error: OAuth error: device code expired");
        return "";
      },
    });
    await expect(
      backend.login({ ...ref(dir), type: "oauth", bridge: bridge(["free"]).bridge }),
    ).rejects.toThrow(m.kiroSignInUnfinished());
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
      run: async () => {
        throw signedOut();
      },
    });
    await expect(backend.health(ref(dir))).resolves.toEqual({ state: "unsigned" });
    await expect(backend.renew(ref(dir), "proactive")).resolves.toEqual({
      outcome: "no_credential",
    });
  });

  // The real command path: kiro-cli's own answer in a folder with no sign-in,
  // printed on stdout before it exits 1, reaches the reading.
  it("reads the signed-out answer a kiro-cli program prints as unsigned, in the account's own data folder", async () => {
    const dir = scratchDir("kiro-account-");
    const program = join(scratchDir("kiro-program-"), "kiro-cli");
    writeFileSync(
      program,
      `#!/bin/sh\n[ "$XDG_DATA_HOME" = "${dir}" ] || exit 9\necho '{"account":null}'\nexit 1\n`,
    );
    chmodSync(program, 0o755);
    const backend = new KiroAccountBackend({ command: program, env: () => ({}) });
    await expect(backend.health(ref(dir))).resolves.toEqual({ state: "unsigned" });
  });

  it("keeps the last model list when a later read fails", async () => {
    const dir = scratchDir("kiro-account-");
    let answers = true;
    const backend = new KiroAccountBackend({
      run: async () => {
        if (answers) return LIST_MODELS;
        throw new Error("Not logged in.");
      },
    });
    await backend.discoverModels(ref(dir));
    answers = false;
    await expect(backend.discoverModels(ref(dir))).resolves.toEqual([
      { id: "auto" },
      { id: "claude-sonnet-5.5" },
    ]);
  });

  it("signs out with kiro-cli logout in the account's folder", async () => {
    const dir = scratchDir("kiro-account-");
    const seen: { args: string[]; root: string }[] = [];
    const backend = new KiroAccountBackend({
      run: async (args, root) => {
        seen.push({ args: [...args], root });
        return "You are now logged out\n";
      },
    });
    await expect(backend.logout(ref(dir))).resolves.toEqual({ login: "signed-out" });
    expect(seen).toEqual([{ args: ["logout"], root: dir }]);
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
