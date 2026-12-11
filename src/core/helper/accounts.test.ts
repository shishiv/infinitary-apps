import { join } from "node:path";
import { expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import type { KiroCommand } from "../kiro/kiroAccountBackend";
import { catalogRefreshesSettled } from "../pi/modelRuntime";
import { startComputerAccounts } from "./accounts";

// The captain's ask (11/12/2026): a computer that runs work keeps Kiro
// accounts as the home does, each signed in by kiro-cli into a data folder
// of its own in this computer's store.
it("lists Kiro on a computer that runs work, and signs a Kiro account in into its own folder there", async () => {
  const dataDir = scratchDir("computer-accounts-");
  const roots: string[] = [];
  const run: KiroCommand = async (args, root, options) => {
    roots.push(root);
    if (args[0] === "login") {
      options?.onStdout?.(
        "Code: NLVB-HDXT\n\nOpen this URL: https://view.awsapps.com/start/#/device?user_code=NLVB-HDXT\n",
      );
      return "";
    }
    if (args[0] === "whoami") return '{"accountType":"BuilderId","email":"person@example.test"}\n';
    if (args[0] === "chat") return '{"models":[{"model_id":"auto","model_name":"auto"}]}\n';
    return "";
  };
  const accounts = await startComputerAccounts({
    dataDir,
    clock: false,
    onAllowance: () => {},
    kiro: { run },
  });
  try {
    expect(accounts.providers().find((provider) => provider.id === "kiro")).toMatchObject({
      authTypes: ["oauth"],
      connected: false,
    });
    const account = await accounts.vault.add("kiro", "oauth", {
      prompt: async () => "free",
      notify: () => {},
      openExternal: async () => {},
    });
    const binding = accounts.vault.binding(account.id);
    expect(binding).toMatchObject({ via: "kiro-root" });
    const rootDir = binding.via === "kiro-root" ? binding.rootDir : "";
    expect(rootDir.startsWith(join(dataDir, "accounts"))).toBe(true);
    expect(new Set(roots)).toEqual(new Set([rootDir]));
    // The reads a sign-in starts write to the store; they settle before it is removed.
    await accounts.readModels?.(account.id);
    await accounts.readAllowance("test");
    await catalogRefreshesSettled();
  } finally {
    accounts.close();
  }
});
