import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { BrowserViewer } from "@core/browser/browserViews";
import { CONTRACT_CHANGES } from "@core/connection/contractChanges";
import { claimLink } from "@core/devices/dial";
import { FirstMates } from "@core/devices/firstMates";
import { createKeyIdentity } from "@core/devices/identity";
import { JoinedHome } from "@core/devices/joinedHome";
import { lockFolder } from "@core/helper/lock";
import type { HomeHandOver } from "@core/homeMove/outgoing";
import { CardNotifier } from "@core/notifications";
import { upgradeCommandFor } from "@core/update/updateChannels";
import type { CardDraft } from "@shared/cardDrafts";
import type { Card } from "@shared/cards";
import { HERE } from "@shared/deviceNames";
import { deviceGrantSchema, type ThisMac } from "@shared/devices";
import { type FirstMatesView, OWN_FIRST_MATE } from "@shared/firstMates";
import * as m from "@shared/i18n/messages.generated";
import { PROTOCOL_MAJORS_BEHIND, PROTOCOL_VERSION } from "@shared/ipc";
import { DEFAULT_SAVED_KEYMAP, presetKeymap } from "@shared/keymap";
import type { PersonalExtensionView } from "@shared/personal/manifest";
import { DEFAULT_SHELL_PREFERENCES, type ShellPreferences } from "@shared/preferences";
import type { StandbyViews } from "@shared/standby";
import { describe, expect, it, vi } from "vitest";
import { claimedPort } from "../../tests/helpers/claimedPort";
import {
  answerInOwnWords,
  CAPTAIN,
  OWN_READS,
  ownCards,
  ownWords,
} from "../../tests/helpers/firstMatesOwnWords";
import { scratchDir } from "../../tests/helpers/scratchDirs";
import { OFFERED, otherMac, shown, stopEachTest, stops } from "../../tests/helpers/shellStandIns";
import { viewShell as shell } from "../../tests/helpers/viewShell";
import type { ShellOptions } from "./shell";
import { namedHere } from "./view/namedHere";

/**
 * What this app is, and the switch between holding Firstmate and controlling
 * it on another Mac (docs/view.md): the shell against a real other Mac - the
 * real connection and pairing over a stand-in core - with a stand-in for
 * this Mac's own core. The window on the first mate's own computer is
 * shell.localWindow.test.ts, and the window beside a command's first mate
 * shell.beside.test.ts.
 */

stopEachTest();

/**
 * What a view asked of the other Mac's settings, leaving out the one ask it
 * makes there on connect: joining its own styles and themes (INF-9312's plan,
 * part 2), never its look.
 */
const settingsAsks = (asked: readonly string[]) =>
  asked.filter(
    (channel) => channel.startsWith("inf:settings:") && channel !== "inf:settings:own-list:join",
  );

describe("the app as a view of another Mac", () => {
  it("joins with a pasted link: stops its own Firstmate and asks the other Mac instead", async () => {
    const pro = await otherMac();
    const air = shell();
    await air.shell.start();
    expect(air.shell.thisMac()).toEqual({ role: "home", left: null });
    expect(await air.shell.dispatch("inf:app:healthcheck", [])).toEqual({
      ownCore: "inf:app:healthcheck",
    });
    // The core reaches the computers that run work through the connection,
    // and keeps its own SSH connection to each it added by its address, paused in sleep.
    expect(air.own.attach).toHaveBeenCalledWith(air.startConnectionSpy.mock.results[0]?.value);
    expect(air.own.ssh.start).toHaveBeenCalledTimes(1);
    // Pairing follows this Mac's network, so the connection listens where this Mac is now.
    expect(air.own.follow).toHaveBeenCalledTimes(1);
    air.shell.suspended();
    air.shell.resumed();
    expect(air.own.ssh.suspend).toHaveBeenCalledTimes(1);
    // Each device hears that this Mac goes to sleep (docs/devices.md, "Taking over").
    expect(air.own.goodbye).toHaveBeenCalledTimes(1);
    expect(air.own.ssh.resume).toHaveBeenCalledTimes(1);

    // A size key asks its own core as the captain, as the Size picker does,
    // so the catalog leaves the step's trail.
    air.shell.size["size.larger"]();
    await air.until(() =>
      air.own.dispatch.mock.calls.some(([channel]) => channel === "inf:settings:appearance:set"),
    );
    expect(
      air.own.dispatch.mock.calls.find(([channel]) => channel === "inf:settings:appearance:set"),
    ).toEqual([
      "inf:settings:appearance:set",
      [{ ...DEFAULT_SHELL_PREFERENCES.appearance, size: 110 }],
      { kind: "captain" },
      undefined,
    ]);

    // This Mac's own keys, kept by its own core.
    const own = {
      ...DEFAULT_SAVED_KEYMAP,
      keys: { "commands.search": [{ key: "p", meta: true }] },
    };
    air.shell.keymap.save(own);
    expect(air.shell.keymap.bindings()["commands.search"]).toEqual([{ key: "p", meta: true }]);

    await expect(air.shell.join(await pro.link())).resolves.toEqual({ ok: true });
    await air.until(() => air.restartWindows.mock.calls.length === 1);
    // Its own core and connection stopped, its SSH connections first, and nothing listens for devices here.
    expect(air.own.dispose).toHaveBeenCalledTimes(1);
    expect(air.own.stopSsh).toHaveBeenCalledTimes(1);
    expect(air.closeConnection).toHaveBeenCalledTimes(1);
    expect(air.own.unreach).toHaveBeenCalledTimes(1);
    expect(air.own.unfollow).toHaveBeenCalledTimes(1);
    expect(air.shell.core()).toBeNull();
    expect(air.shell.dictationEnabled()).toBe(false);
    await air.until(() => air.view().contact === "in-reach");
    expect(air.view()).toMatchObject({ role: "view", name: "MacBook Pro", address: "127.0.0.1" });
    expect(pro.pairing.list().map((device) => device.name)).toEqual(["MacBook Air"]);

    // What a view may ask goes to the other Mac.
    expect(await air.shell.dispatch("inf:app:healthcheck", [])).toMatchObject({
      platform: "other-os",
    });
    await expect(air.shell.dispatch("inf:voice:status", [])).rejects.toThrow(
      "answered only on the computer where your first mate lives",
    );
    expect(pro.asked).not.toContain("inf:voice:status");
    // Its computers and phones are asked there (INF-1352's plan, piece 2).
    await expect(air.shell.dispatch("inf:devices:list", [])).rejects.toThrow("malformed request");
    expect(pro.asked).toContain("inf:devices:list");
    // Its look starts from the other Mac's, then is its own.
    expect((await air.shell.dispatch("inf:shell:preferences", [])).appearance).toMatchObject({
      theme: "light",
      size: 125,
    });
    await air.shell.dispatch("inf:settings:appearance:set", [{ theme: "dark", size: 110 }]);
    expect(air.shell.preferences.get().appearance).toEqual({ theme: "dark", size: 110 });
    expect(settingsAsks(pro.asked)).toEqual([]);
    // INF-3660's plan, "Your panels, in every window": "the first mate would
    // send each panel's built files over the window's connection, instead of
    // naming a folder", so this Mac asks there, and the panels switch it
    // shows is the first mate's.
    pro.stage.panel = { builtFor: "9.9.9", files: [{ path: "panel.mjs", data: "ZXhwb3J0IHt9" }] };
    const notes = { source: "yours" as const, id: "notes", version: "0".repeat(16) };
    expect(await air.shell.panelFiles(notes)).toEqual(pro.stage.panel);
    expect(pro.asked).toContain("inf:plugins:files");
    await air.until(() => air.shell.preferences.get().panels.enabled);
    // Its keys are this Mac's own here too: a new profile's preset to start, kept in its own look.
    expect(air.shell.keymap.current().saved).toEqual(presetKeymap("vim"));
    const here = { ...presetKeymap("vim"), keys: { "settings.open": [] } };
    air.shell.keymap.save(here);
    expect(air.joined.look()?.keyboard).toEqual(here);
    expect(air.own.core.services.preferences.keymap().saved).toEqual(own);
    expect(pro.asked.filter((channel) => channel.includes("keyboard"))).toEqual([]);

    // A push the stage shows reaches the window; the other Mac's look never does.
    pro.events.emit("inf:models:changed", { ok: true });
    pro.events.emit("inf:shell:preferences", DEFAULT_SHELL_PREFERENCES);
    pro.events.emit("inf:voice:progress", {
      file: "model.onnx",
      fileIndex: 0,
      fileCount: 1,
      fraction: 0.5,
    });
    await air.until(() => air.pushes.some((push) => push.channel === "inf:models:changed"));
    // The look told here is this Mac's own; the one the other Mac just sent
    // (the catalog's size) never is, though its panels switch is followed.
    const looks = air.pushes
      .filter((push) => push.channel === "inf:shell:preferences")
      .map((push) => (push.payload as ShellPreferences).appearance);
    expect(looks.at(-1)).toEqual({ theme: "dark", size: 110 });
    expect(looks.filter((look) => look.size === DEFAULT_SHELL_PREFERENCES.appearance.size)).toEqual(
      [],
    );

    // INF-3660's plan: "Panels being built ... stay with a window on the first
    // mate's computer", so this Mac hears the captain's panels and none being built.
    const panel: PersonalExtensionView = {
      id: "notes",
      source: "yours",
      by: null,
      title: "Notes",
      placement: { x: "left", y: "top" },
      order: 100,
      size: "content",
      present: true,
      ownPresence: false,
      moves: false,
      running: false,
      reads: [],
      sql: [],
      panel: null,
      frame: { version: "0".repeat(16) },
      server: null,
      cardViews: [],
      cards: {},
      header: [],
      commands: [],
      error: null,
    };
    pro.events.emit("inf:plugins:personal", {
      extensions: [panel],
      drafts: [{ ...panel, id: "notes-being-built", running: true }],
    });
    await air.until(() => air.pushes.some((push) => push.channel === "inf:plugins:personal"));
    expect(air.pushes.find((push) => push.channel === "inf:plugins:personal")?.payload).toEqual({
      extensions: [panel],
    });

    // Its size keys step this Mac's own look, through the same door, and never ask there.
    air.shell.size["size.larger"]();
    await air.until(() => air.shell.preferences.get().appearance.size === 125);
    expect(settingsAsks(pro.asked)).toEqual([]);
  });

  it("starts as a view after joining, with no core, and Leave brings its own Firstmate back in place", async () => {
    const pro = await otherMac();
    const dir = join(scratchDir("infinitary-shell-"), "joined");
    new JoinedHome(dir).join(
      await claimLink(await pro.link(), { kind: "view", name: "MacBook Air" }),
      Date.UTC(2026, 9, 3, 14, 6),
    );
    const air = shell(dir);
    await air.shell.start();
    expect(air.startCore).not.toHaveBeenCalled();
    await air.until(() => air.view().contact === "in-reach");

    await air.shell.leave();
    expect(pro.pairing.list()).toEqual([]);
    // This Mac's own Firstmate starts here, the first time this process runs it.
    expect(air.startCore).toHaveBeenCalledTimes(1);
    expect(air.relaunch).not.toHaveBeenCalled();
    expect(air.restartWindows).toHaveBeenCalledTimes(1);
    expect(air.shell.thisMac()).toMatchObject({
      role: "home",
      left: { name: "MacBook Pro", reason: "left" },
    });
    expect(air.joined.read()).toBeNull();
  });

  it("starts the app again to bring its own Firstmate back when this process already ran it", async () => {
    const pro = await otherMac();
    const air = shell();
    await air.shell.start();
    await air.shell.join(await pro.link());
    await air.until(() => air.view().contact === "in-reach");
    await air.shell.leave();
    expect(air.startCore).toHaveBeenCalledTimes(1);
    expect(air.relaunch).toHaveBeenCalledTimes(1);
  });

  // INF-3307's audit, row 10: two joins answered together each switched the
  // window to a view, and the first view stayed open beside the second.
  it("joins once when two links are pasted together, and leaves no second view open", async () => {
    const pro = await otherMac();
    const studio = await otherMac();
    const air = shell();
    await air.shell.start();
    const [first, second] = await Promise.all([
      air.shell.join(await pro.link()),
      air.shell.join(await studio.link()),
    ]);
    expect([first, second]).toEqual([{ ok: true }, { ok: false, refused: "other" }]);
    // The second link is never used, so the other computer keeps no device for it.
    expect(studio.pairing.list()).toEqual([]);
    await air.until(() => air.restartWindows.mock.calls.length === 1);
    await air.until(() => air.view().contact === "in-reach");
    expect(air.sockets.filter((socket) => socket.readyState === socket.OPEN)).toHaveLength(1);
    expect(pro.pairing.list().map((device) => device.name)).toEqual(["MacBook Air"]);
    expect(air.own.dispose).toHaveBeenCalledTimes(1);
  });

  it("returns to its own first launch, saying so, when the other Mac removes it", async () => {
    const pro = await otherMac();
    const dir = join(scratchDir("infinitary-shell-"), "joined");
    const grant = await claimLink(await pro.link(), { kind: "view", name: "MacBook Air" });
    new JoinedHome(dir).join(grant, Date.now());
    const air = shell(dir);
    await air.shell.start();
    await air.until(() => air.view().contact === "in-reach");
    pro.pairing.remove(grant.deviceId);
    await air.until(() => air.shell.thisMac().role === "home");
    expect(air.shell.thisMac()).toMatchObject({
      left: { name: "MacBook Pro", reason: "removed" },
    });
    expect(air.joined.read()).toBeNull();
  });

  it("steps down for a takeover it hears as its first mate starts only once it holds it: the record goes aside and the first mate stops", async () => {
    const pro = await otherMac();
    const grant = await claimLink(await pro.link(), { kind: "view", name: "MacBook Air" });
    const userData = scratchDir("infinitary-shell-home-");
    writeFileSync(join(userData, "firstmate.db"), "the record");
    const air = shell();
    (air.own.core.paths as { userData?: string }).userData = userData;
    // The copy that took over answers as the core starts, before this app holds it.
    air.startCore.mockImplementation((async (hooks?: {
      onHomeMoved?: (handOver: HomeHandOver | null) => void;
    }) => {
      hooks?.onHomeMoved?.({ move: "took-over-1", grant, homeNumber: 2, name: "Mac Studio" });
      return air.own.core;
    }) as unknown as () => Promise<typeof air.own.core>);
    await air.shell.start();
    await air.until(() => air.relaunch.mock.calls.length === 1);
    expect(air.own.dispose).toHaveBeenCalledTimes(1);
    expect(existsSync(join(userData, "firstmate.db"))).toBe(false);
    expect(readFileSync(join(userData, "moved-away", "took-over-1", "firstmate.db"), "utf8")).toBe(
      "the record",
    );
    expect(air.joined.read()?.grant.deviceId).toBe(grant.deviceId);
    expect(air.joined.homeNumber()).toBe(2);
  });

  it("refuses a change at once while the other Mac is out of reach, and says as of when", async () => {
    const pro = await otherMac();
    const air = shell();
    await air.shell.start();
    await air.shell.join(await pro.link());
    await air.until(() => air.view().contact === "in-reach");
    await pro.quit();
    await air.until(() => air.view().contact === "closed");
    expect(air.view().heardAt).not.toBeNull();
    await expect(air.shell.dispatch("inf:cards:close", ["card-1"])).rejects.toThrow("out of reach");
    expect(pro.asked).not.toContain("inf:cards:close");
    expect(
      air.pushes.some(
        (push) =>
          push.channel === "inf:devices:this-mac" &&
          (push.payload as ThisMac).role === "view" &&
          (push.payload as { contact: string }).contact === "closed",
      ),
    ).toBe(true);
  });

  // INF-1352's plan, the captain's answer one_rule=every-view: this Mac does what the first
  // mate's own window would, whatever started it.
  it("asks what the first mate's own window would and opens the pages it sends", async () => {
    const mini = await otherMac();
    const air = shell();
    await air.shell.start();
    await air.shell.join(await mini.link());
    await air.until(() => air.view().contact === "in-reach");

    // Its Settings are asked there; the stand-in core's refusal is its answer.
    await expect(air.shell.dispatch("inf:settings:routing:get", [])).rejects.toThrow(
      "malformed request",
    );
    expect(mini.asked).toContain("inf:settings:routing:get");
    await air.shell.dispatch("inf:settings:appearance:set", [{ theme: "dark", size: 110 }]);
    expect(air.shell.preferences.get().appearance).toEqual({ theme: "dark", size: 110 });
    await expect(
      air.shell.dispatch("inf:devices:invite", [{ kind: "view", at: "127.0.0.1:1" }]),
    ).rejects.toThrow("malformed request");
    expect(mini.asked.filter((channel) => /appearance/.test(channel))).toEqual([]);
    expect(mini.asked).toContain("inf:devices:invite");

    const page = "https://auth.openai.com/oauth/authorize?client_id=app";
    mini.events.emit("inf:auth:notice", {
      providerId: "openai-codex",
      kind: "auth_url",
      message: "Finish signing in with your browser.",
      url: page,
    });
    mini.events.emit("inf:app:open-page", { url: page });
    await air.until(() => air.opened.length === 1);
    expect(air.opened).toEqual([page]);
    expect(air.pushes.map((push) => push.channel)).toContain("inf:auth:notice");
    expect(air.pushes.map((push) => push.channel)).not.toContain("inf:app:open-page");

    // One sent while this Mac was away is old news when the welcome replays it.
    air.sockets.at(-1)?.terminate();
    mini.events.emit("inf:app:open-page", { url: `${page}&again` });
    mini.events.emit("inf:models:changed", { ok: true });
    await air.until(() => air.pushes.some((push) => push.channel === "inf:models:changed"));
    expect(air.opened).toEqual([page]);
  });

  // INF-3486: a sentence the first mate's computer writes of itself as this computer names
  // that computer on one that controls it, and the captain's own words stay as they are.
  it("names that Mac where its own refusals and feed lines say this computer", async () => {
    const mini = await otherMac();
    const air = shell();
    await air.shell.start();
    await air.shell.join(await mini.link());
    await air.until(() => air.view().contact === "in-reach");
    const named = ownWords("MacBook Pro");

    expect(await air.shell.dispatch("inf:feed:recent", [])).toEqual([
      { kind: "info", text: named.note, at: 1, taskKey: "HAR-1", event: "note", saidHere: true },
      { ...CAPTAIN, at: 2 },
    ]);
    expect(await air.shell.dispatch("inf:cards:open-page", ["page-card"])).toEqual({
      refusal: named.openPage,
    });
    expect(await air.shell.dispatch("inf:browser:reopen", ["sign-up"])).toEqual({
      ok: false,
      text: named.reopen,
    });
    const refused = await air.shell.dispatch("inf:browser:stop", ["sign-up"]).catch((e) => e);
    expect(refused).toBeInstanceOf(Error);
    expect(refused.message).toContain(named.stop);
    expect(refused.message).not.toContain(HERE.This);

    // INF-3676: a task's record and the cards it wrote itself, read or pushed, are named too
    // (`namedHere.test.ts` owns what each names); a crewmate's card stays as it was.
    mini.show(ownCards());
    await air.until(() => air.pushes.some((push) => push.channel === "inf:cards"));
    for (const [channel, args] of OWN_READS) {
      const answer = await air.shell.dispatch(channel, [...args]);
      expect(answer).toEqual(namedHere(channel, answerInOwnWords(channel), () => "MacBook Pro"));
      expect(answer).not.toEqual(answerInOwnWords(channel));
    }
    expect(air.pushes.find((push) => push.channel === "inf:cards")?.payload).toEqual(
      namedHere("inf:cards:list", ownCards(), () => "MacBook Pro"),
    );
  });

  // The captain's answer on the review of one rule for every view: a home too old to list the
  // change is told apart, so the window can say it needs an update instead of asking.
  it("knows when the first mate there is too old to answer what every view asks", async () => {
    // Major 16 folded these names in, so the older first mates here are on major 15.
    const older = await otherMac({ protocolVersion: "15.0.0", changes: [] });
    const air = shell();
    await air.shell.start();
    await air.shell.join(await older.link());
    await air.until(() => air.view().contact === "in-reach");
    await air.until(() => air.shell.thisMac().role === "view");
    expect(air.shell.thisMac()).toMatchObject({
      role: "view",
      needsUpdateThere: true,
      returnsNeedUpdateThere: true,
      devicesNeedUpdateThere: true,
    });

    // One that answers every view's settings but not yet its devices (INF-1352's plan, piece 2).
    const before = await otherMac({ protocolVersion: "15.0.0", changes: ["every-view-asks"] });
    const mini = shell();
    await mini.shell.start();
    await mini.shell.join(await before.link());
    await mini.until(() => mini.view().contact === "in-reach");
    await mini.until(() => mini.shell.thisMac().role === "view");
    expect(mini.shell.thisMac()).toMatchObject({ role: "view", devicesNeedUpdateThere: true });
    expect(mini.shell.thisMac()).not.toHaveProperty("needsUpdateThere");
    // A first mate that sends no panel's files yet leaves the captain's
    // panels off here, as before (INF-3660's plan, "Your panels, in every window").
    await mini.until(() => before.asked.includes("inf:cards:list"));
    expect(mini.shell.preferences.get().panels.enabled).toBe(false);

    const current = await otherMac();
    const pro = shell();
    await pro.shell.start();
    await pro.shell.join(await current.link());
    await pro.until(() => pro.view().contact === "in-reach");
    expect(pro.shell.thisMac()).not.toHaveProperty("needsUpdateThere");
    expect(pro.shell.thisMac()).not.toHaveProperty("devicesNeedUpdateThere");
    expect(pro.shell.thisMac()).not.toHaveProperty("returnsNeedUpdateThere");
  });

  // INF-3454's plan, the captain's answer direction=catch-here: a sign-in page whose browser
  // comes back to the other computer's loopback address is caught here at its port and
  // handed back; when the port is taken here, the window asks for the address instead.
  it("catches a sign-in's return at its port here and hands it to the other computer, once", async () => {
    const pro = await otherMac();
    const air = shell();
    await air.shell.start();
    await air.shell.join(await pro.link());
    await air.until(() => air.view().contact === "in-reach");

    const port = await claimedPort();
    const page = "https://accounts.google.com/o/oauth2/v2/auth?client_id=app";
    pro.events.emit("inf:app:sign-in-page", { url: page, id: "return-1", port });
    await air.until(() => air.opened.includes(page));
    expect(air.view().signInReturn).toEqual({ id: "return-1", caught: true });
    expect(air.pushes.map((push) => push.channel)).not.toContain("inf:app:sign-in-page");

    const back = await fetch(`http://127.0.0.1:${port}/?state=s1&code=4%2F0Aan&scope=gmail`);
    expect(back.status).toBe(200);
    expect(await back.text()).toBe("Signed in to Google.");
    expect(pro.returns).toEqual([
      { id: "return-1", address: "/?state=s1&code=4%2F0Aan&scope=gmail" },
    ]);
    await expect(fetch(`http://127.0.0.1:${port}/?state=s1&code=again`)).rejects.toThrow();
    expect(pro.returns).toHaveLength(1);

    pro.events.emit("inf:app:sign-in-ended", { id: "return-1" });
    await air.until(() => air.view().signInReturn === undefined);
  });

  it("asks for the address when something here already holds the sign-in's port", async () => {
    const pro = await otherMac();
    const air = shell();
    await air.shell.start();
    await air.shell.join(await pro.link());
    await air.until(() => air.view().contact === "in-reach");

    const holder = createServer((_request, response) => response.end("someone else"));
    const port = await claimedPort();
    await new Promise<void>((resolve) => holder.listen(port, "127.0.0.1", resolve));
    stops.push(() => new Promise<void>((resolve) => holder.close(() => resolve())));
    const page = "https://accounts.google.com/o/oauth2/v2/auth?client_id=app&taken";
    pro.events.emit("inf:app:sign-in-page", { url: page, id: "return-2", port });
    await air.until(() => air.opened.includes(page));
    expect(air.view().signInReturn).toEqual({ id: "return-2", caught: false });
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("someone else");
    expect(pro.returns).toEqual([]);

    pro.events.emit("inf:app:sign-in-ended", { id: "return-2" });
    await air.until(() => air.view().signInReturn === undefined);
  });

  // INF-1352's plan, piece 3: any view watches a task's browser as pictures over the
  // connection, and a view of an older first mate says to update it instead.
  it("shows a task's browser from the other Mac in each window that watches it, and watches again after a drop", async () => {
    const mini = await otherMac();
    const air = shell();
    await air.shell.start();
    await air.shell.join(await mini.link());
    await air.until(() => air.view().contact === "in-reach");
    expect(air.shell.thisMac()).not.toHaveProperty("browserNeedsUpdateThere");

    const window = (): BrowserViewer & { seen: string[]; close: () => void } => {
      const gone: (() => void)[] = [];
      const seen: string[] = [];
      return {
        seen,
        show: (frame) => seen.push(`${frame.taskId}:${frame.data}`),
        onGone: (listener) => gone.push(listener),
        close: () => {
          for (const listener of gone.splice(0)) listener();
        },
      };
    };
    const first = window();
    const second = window();
    expect(await air.shell.dispatch("inf:browser:watch", ["t1"], first)).toEqual({
      watching: true,
    });
    expect(await air.shell.dispatch("inf:browser:watch", ["t1"], second)).toEqual({
      watching: true,
    });
    expect(mini.asked.filter((channel) => channel === "inf:browser:watch")).toHaveLength(1);
    expect(mini.pages.watchers("t1")).toBe(1);
    mini.pages.paint("t1", "page-1");
    await air.until(() => first.seen.length === 1 && second.seen.length === 1);
    expect(first.seen).toEqual(["t1:page-1"]);

    // Only a window that watches gives the page its room.
    const room = { width: 1200, height: 760 };
    await air.shell.dispatch("inf:browser:size", ["t2", room], first);
    await air.shell.dispatch("inf:browser:size", ["t1", room], first);
    await air.until(() => mini.pages.rooms.length === 1);
    expect(mini.pages.rooms).toEqual([{ taskId: "t1", size: room }]);

    // The connection drops: the other Mac forgets the watch, and the welcome asks it again.
    air.sockets.at(-1)?.terminate();
    await air.until(() => mini.pages.log.length === 3);
    expect(mini.pages.log).toEqual(["+t1", "-t1", "+t1"]);
    await air.until(() => mini.pages.rooms.length === 2);
    expect(mini.pages.rooms[1]).toEqual({ taskId: "t1", size: room });
    mini.pages.paint("t1", "page-2");
    await air.until(() => second.seen.length === 2);

    first.close();
    mini.pages.paint("t1", "page-3");
    await air.until(() => second.seen.length === 3);
    expect(first.seen).toEqual(["t1:page-1", "t1:page-2"]);
    await air.shell.dispatch("inf:browser:unwatch", ["t1"], second);
    await air.until(() => mini.pages.watchers("t1") === 0);
  });

  it("says to update an older first mate before it shows its task's browser here", async () => {
    const older = await otherMac({ protocolVersion: "15.0.0", changes: [] });
    const air = shell();
    await air.shell.start();
    await air.shell.join(await older.link());
    await air.until(() => air.view().contact === "in-reach");
    expect(air.shell.thisMac()).toMatchObject({ role: "view", browserNeedsUpdateThere: true });
    const viewer: BrowserViewer = { show: () => {}, onGone: () => {} };
    expect(await air.shell.dispatch("inf:browser:watch", ["t1"], viewer)).toEqual({
      watching: false,
    });
    expect(older.asked).not.toContain("inf:browser:watch");
  });

  // The other computer's look and voice are its own: they never reach this window.
  it("shows what its Settings follow and none of the other computer's own look", async () => {
    const pro = await otherMac();
    const air = shell();
    await air.shell.start();
    await air.shell.join(await pro.link());
    await air.until(() => air.view().contact === "in-reach");
    pro.events.emit("inf:auth:notice", {
      providerId: "openai-codex",
      kind: "info",
      message: "Signing in.",
    });
    pro.events.emit("inf:shell:preferences", DEFAULT_SHELL_PREFERENCES);
    pro.events.emit("inf:voice:progress", {
      file: "model.onnx",
      fileIndex: 0,
      fileCount: 1,
      fraction: 0.5,
    });
    // Its computers and phones, which its Devices follows (INF-1352's plan, piece 2).
    pro.events.emit("inf:devices", []);
    pro.events.emit("inf:models:changed", { ok: true });
    await air.until(() => air.pushes.some((push) => push.channel === "inf:models:changed"));
    expect(air.pushes.map((push) => push.channel)).toContain("inf:auth:notice");
    expect(air.pushes.map((push) => push.channel)).toContain("inf:devices");
    expect(air.pushes.map((push) => push.channel)).not.toContain("inf:voice:progress");
    // This view's look started from the other Mac's saved one (light), so a
    // push in the catalog's theme would be the look the other Mac just sent.
    expect(
      air.pushes.filter(
        (push) =>
          push.channel === "inf:shell:preferences" &&
          (push.payload as ShellPreferences).appearance.theme ===
            DEFAULT_SHELL_PREFERENCES.appearance.theme,
      ),
    ).toEqual([]);
  });

  it("answers this Mac's own update notice while the other Mac is newer, and never asks it", async () => {
    // Beyond the supported window there: this Mac only reads until it is updated.
    const newerMajor = Number(PROTOCOL_VERSION.split(".")[0]) + PROTOCOL_MAJORS_BEHIND + 1;
    const newerVersion = `${newerMajor}.0.0`;
    // A major that broke views moves the floor to itself (docs/contract.md).
    const pro = await otherMac({ protocolVersion: newerVersion, viewFloor: newerMajor });
    const air = shell();
    await air.shell.start();
    await air.shell.join(await pro.link());
    await air.until(() => air.view().contact === "in-reach" && air.view().readOnly !== null);
    expect(air.view().readOnly).toBe("newer-there");
    // The notice is this Mac's own installed app's, as the Mac where Firstmate lives shows its own.
    expect(await air.shell.dispatch("inf:update:status", [])).toEqual({
      currentVersion: "0.1.28-alpha.3",
      channel: "alpha",
      latestVersion: "0.1.30-alpha.5",
      updateAvailable: true,
      releaseUrl: OFFERED.releaseUrl,
      upgradeCommand: upgradeCommandFor("alpha"),
      checkedAt: expect.any(Number),
    });
    expect(await air.shell.dispatch("inf:update:open-release", [])).toEqual({ ok: true });
    expect(air.ownApp.opened).toEqual([OFFERED.releaseUrl]);
    await expect(air.shell.dispatch("inf:cards:close", ["card-1"])).rejects.toThrow(
      `only reads from a home on ${newerVersion}`,
    );
    expect(pro.asked.filter((channel) => channel.startsWith("inf:update:"))).toEqual([]);
  });

  it("says why a pasted link did not join, and stays as it was", async () => {
    const pro = await otherMac();
    const air = shell();
    await air.shell.start();
    expect(await air.shell.join("https://example.com/not-a-link")).toEqual({
      ok: false,
      refused: "not-a-link",
    });
    expect(await air.shell.join(await pro.link("work"))).toEqual({ ok: false, refused: "kind" });
    const used = await pro.link();
    await claimLink(used, { kind: "view", name: "Someone else" });
    expect(await air.shell.join(used)).toEqual({ ok: false, refused: "used" });
    const away = await pro.link();
    await pro.quit();
    expect(await air.shell.join(away)).toEqual({ ok: false, refused: "unreachable" });
    expect(air.shell.thisMac()).toEqual({ role: "home", left: null });
    expect(air.own.dispose).not.toHaveBeenCalled();
  });
});

/**
 * A Mac that both controls Firstmate on another and runs its work (docs/view.md, "A Mac that
 * runs work"): one device on that Mac's list, whose window and work keep the same grant.
 */
// A run asked to stop while its first mate is still starting (docs/run.md, "Quit and Stop") quits
// cleanly: its core and connection stop as a quit stops them, never left running as the app ends.
describe("a quit while this computer's own first mate starts", () => {
  it("stops that first mate once it started, before the quit goes on", async () => {
    const mini = shell(undefined, undefined, { headless: true });
    let started: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      started = resolve;
    });
    mini.startCore.mockImplementationOnce(async () => {
      await held;
      return mini.own.core;
    });
    const starting = mini.shell.start();
    await mini.until(() => mini.startCore.mock.calls.length === 1);
    let disposed = false;
    const disposing = mini.shell.dispose().then(() => {
      disposed = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(disposed).toBe(false);
    started();
    await starting;
    await disposing;
    expect(mini.own.dispose).toHaveBeenCalledTimes(1);
    expect(mini.closeConnection).toHaveBeenCalledTimes(1);
  });
});

describe("a Mac that controls another and runs its work", () => {
  const workDir = () => join(scratchDir("infinitary-shell-work-"), "work");
  const sam = { name: "sam", uid: 501 };

  it("joins with a link for a Mac: controls it, and its work keeps the same grant and starts in the background", async () => {
    const pro = await otherMac({}, { joinsFromAnotherMac: true });
    const dataDir = workDir();
    // The run the background starts takes the work folder, as a real one does.
    const background = vi.fn(async () => {
      lockFolder(dataDir);
      return "running" as const;
    });
    const air = shell(undefined, { dataDir, background });
    await air.shell.start();
    expect(await air.shell.join(await pro.link("mac"))).toEqual({ ok: true });
    await air.until(() => air.shell.thisMac().role === "view");
    await air.until(() => air.view().contact === "in-reach");
    expect(air.view().runsWork).toBe(true);
    expect(pro.pairing.list()).toEqual([
      expect.objectContaining({ kind: "mac", name: "MacBook Air", user: userInfo().username }),
    ]);
    await expect.poll(() => background.mock.calls.length).toBe(1);
    // The background starts this app itself: no copy to keep.
    expect(background).toHaveBeenCalledWith({ launcher: null, app: null });
    const work = new JoinedHome(dataDir).read()?.grant;
    expect({ ...air.joined.read()?.grant, also: undefined }).toEqual(work);
  });

  // The captain's ask (INF-4835): "Set it up again by itself, and say why when it still cannot".
  it("says why its work could not be set up, tells its home, and sets it up again on the home's Fix it", async () => {
    const pro = await otherMac({}, { joinsFromAnotherMac: true });
    const dataDir = workDir();
    // macOS refuses the background item once, as while Login Items keeps it out.
    const answers: ("failed" | "running")[] = ["failed", "running"];
    const background = vi.fn(async () => {
      const answer = answers.shift() ?? "running";
      if (answer === "running") lockFolder(dataDir);
      return answer;
    });
    const air = shell(undefined, { dataDir, background });
    await air.shell.start();
    expect(await air.shell.join(await pro.link("mac"))).toEqual({ ok: true });
    await air.until(() => air.view().contact === "in-reach");
    await air.until(() => air.view().workSetup?.reason === "background-off");
    expect(air.view().workSetup).toEqual({ state: "blocked", reason: "background-off" });
    const deviceId = air.joined.read()?.grant.deviceId;
    await expect
      .poll(() => pro.workSetups.at(-1))
      .toEqual({ view: deviceId, report: { state: "blocked", reason: "background-off" } });
    expect(new JoinedHome(dataDir).read()?.grant.deviceId).toBe(deviceId);

    expect(pro.fixWork(deviceId as string)).toBe(true);
    await expect.poll(() => background.mock.calls.length).toBe(2);
    await air.until(() => air.view().workSetup === undefined);
    await expect
      .poll(() => pro.workSetups.at(-1))
      .toEqual({ view: deviceId, report: { state: "running" } });
  });

  // A person's report: "no way to dismiss this alert". After a trip to System
  // Settings the window comes back to the front, and the notice clears by itself.
  it("checks its work again as its window comes back to the front while the work could not start", async () => {
    const pro = await otherMac({}, { joinsFromAnotherMac: true });
    const dataDir = workDir();
    const answers: ("failed" | "running")[] = ["failed", "running"];
    const background = vi.fn(async () => {
      const answer = answers.shift() ?? "running";
      if (answer === "running") lockFolder(dataDir);
      return answer;
    });
    const air = shell(undefined, { dataDir, background });
    await air.shell.start();
    expect(await air.shell.join(await pro.link("mac"))).toEqual({ ok: true });
    await air.until(() => air.view().workSetup?.reason === "background-off");
    const checks = vi.spyOn(air.shell, "checkWork");
    air.shell.windowFront(false);
    expect(checks).not.toHaveBeenCalled();

    air.shell.windowFront(true);
    expect(checks).toHaveBeenCalledTimes(1);
    await air.until(() => air.view().workSetup === undefined);
    expect(background).toHaveBeenCalledTimes(2);
    air.shell.windowFront(false);
    air.shell.windowFront(true);
    expect(checks).toHaveBeenCalledTimes(1);
  });

  it("still says why on its own window when its home is from before and does not listen for it", async () => {
    const pro = await otherMac({ changes: [] }, { joinsFromAnotherMac: true });
    const dataDir = workDir();
    const background = vi.fn(async () => "failed" as const);
    const air = shell(undefined, { dataDir, background });
    await air.shell.start();
    expect(await air.shell.join(await pro.link("mac"))).toEqual({ ok: true });
    await air.until(() => air.view().contact === "in-reach");
    await air.until(() => air.view().workSetup?.reason === "background-off");
    expect(pro.asked).not.toContain("inf:devices:work-setup");
  });

  // INF-5468's plan, piece 2: a home from before the newer-work reason hears what it can read.
  it("names work a newer Infinitary saved, and tells a home from before that reason only that its work is not reached", async () => {
    const pro = await otherMac(
      { changes: CONTRACT_CHANGES.names.filter((name) => name !== "work-setup-newer-work") },
      { joinsFromAnotherMac: true },
    );
    const dataDir = workDir();
    // The work folder holds a grant a newer Infinitary saved, on a record version this one does not know.
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "home.json"), `${JSON.stringify({ version: 2 })}\n`);
    const background = vi.fn(async () => "running" as const);
    const air = shell(undefined, { dataDir, background });
    await air.shell.start();
    expect(await air.shell.join(await pro.link("mac"))).toEqual({ ok: true });
    await air.until(() => air.view().workSetup?.reason === "newer-work");
    const deviceId = air.joined.read()?.grant.deviceId;
    await expect
      .poll(() => pro.workSetups.at(-1))
      .toEqual({ view: deviceId, report: { state: "blocked", reason: "not-reached" } });
    expect(background).not.toHaveBeenCalled();
    expect(readFileSync(join(dataDir, "home.json"), "utf8")).toBe('{"version":2}\n');
  });

  it("sets its work up again at launch when the work folder lost its grant", async () => {
    const pro = await otherMac({}, { joinsFromAnotherMac: true });
    const dataDir = workDir();
    const grant = await claimLink(await pro.link("mac"), {
      kind: "mac",
      name: "MacBook Air",
      user: sam,
    });
    const joinedDir = join(scratchDir("infinitary-shell-"), "joined");
    new JoinedHome(joinedDir).join(grant, Date.UTC(2026, 9, 3, 14, 6));
    const background = vi.fn(async () => {
      lockFolder(dataDir);
      return "running" as const;
    });
    const air = shell(joinedDir, { dataDir, background });
    await air.shell.start();
    await air.until(() => air.view().contact === "in-reach");
    await expect.poll(() => background.mock.calls.length).toBe(1);
    expect(new JoinedHome(dataDir).read()?.grant).toEqual(grant);
    await expect
      .poll(() => pro.workSetups.at(-1))
      .toEqual({ view: grant.deviceId, report: { state: "running" } });
  });

  // The captain's pick on the review (INF-4850): "Wait for the first connection, then set the work up".
  it("sets nothing up again at launch for a Mac its home removed while its app was closed", async () => {
    const pro = await otherMac({}, { joinsFromAnotherMac: true });
    const dataDir = workDir();
    const grant = await claimLink(await pro.link("mac"), {
      kind: "mac",
      name: "MacBook Air",
      user: sam,
    });
    const joinedDir = join(scratchDir("infinitary-shell-"), "joined");
    new JoinedHome(joinedDir).join(grant, Date.UTC(2026, 9, 3, 14, 6));
    // Removed while its app was closed: its work cleaned its folder up, and
    // the window hears it the next time it dials.
    pro.pairing.remove(grant.deviceId, { farewell: true });
    const background = vi.fn(async () => "running" as const);
    const air = shell(joinedDir, { dataDir, background });
    await air.shell.start();
    await air.until(() => air.shell.thisMac().role === "home");
    expect(background).not.toHaveBeenCalled();
    expect(new JoinedHome(dataDir).read()).toBeNull();
  });

  it("opens as a view of the home its work runs for, with no new link, and never again as the device it left", async () => {
    const pro = await otherMac({}, { joinsFromAnotherMac: true });
    const dataDir = workDir();
    const grant = await claimLink(await pro.link("mac"), {
      kind: "mac",
      name: "Mac mini",
      user: sam,
    });
    new JoinedHome(dataDir).join(grant, Date.UTC(2026, 9, 3, 14, 6));
    const joinedDir = join(scratchDir("infinitary-shell-"), "joined");
    const mini = shell(joinedDir, { dataDir });
    await mini.shell.start();
    // It opens straight as the home's view: no first mate of its own starts here.
    expect(mini.startCore).not.toHaveBeenCalled();
    expect(mini.shell.thisMac().role).toBe("view");
    await mini.until(() => mini.view().contact === "in-reach");
    expect(mini.view()).toMatchObject({ name: "MacBook Pro", runsWork: true });
    expect({ ...mini.joined.read()?.grant, also: undefined }).toEqual(grant);

    await mini.shell.leave();
    // Its work keeps the grant until it hears it was removed; Firstmate
    // opened here again is this Mac's own.
    expect(new JoinedHome(dataDir).read()?.grant.deviceId).toBe(grant.deviceId);
    const again = shell(joinedDir, { dataDir });
    await again.shell.start();
    expect(again.startCore).toHaveBeenCalledTimes(1);
    expect(again.shell.thisMac()).toMatchObject({ role: "home", left: { reason: "left" } });
  });

  // INF-4835's plan, piece 3: "Removing an entry never returns a window to its first screen while
  // that Mac's work still runs for the same main Mac under another entry."
  it("carries on as the entry its work keeps when the other Mac removes the one it held, and says so", async () => {
    const pro = await otherMac({}, { joinsFromAnotherMac: true });
    // Its window joined as one entry, and its work as another, as two
    // joins of an older version could leave this Mac.
    const held = await claimLink(await pro.link("mac"), {
      kind: "mac",
      name: "MacBook Air",
      window: true,
      user: sam,
    });
    const joinedDir = join(scratchDir("infinitary-shell-"), "joined");
    new JoinedHome(joinedDir).join(held, Date.now());
    const dataDir = workDir();
    const works = await claimLink(await pro.link("mac"), {
      kind: "mac",
      name: "MacBook Air",
      user: sam,
    });
    new JoinedHome(dataDir).join(works, Date.now());
    const air = shell(joinedDir, { dataDir });
    await air.shell.start();
    await air.until(() => air.view().contact === "in-reach");
    expect(air.joined.read()?.grant.deviceId).toBe(held.deviceId);
    const caughtUp = air.view().caughtUp;
    const seen: string[] = [];
    const viewer: BrowserViewer = {
      show: (frame) => seen.push(`${frame.taskId}:${frame.data}`),
      onGone: () => {},
    };
    await air.shell.dispatch("inf:browser:watch", ["t1"], viewer);
    await air.until(() => pro.pages.watchers("t1") === 1);

    pro.pairing.remove(held.deviceId);
    await air.until(() => air.joined.read()?.grant.deviceId === works.deviceId);
    await air.until(() => air.view().contact === "in-reach");
    // The windows that stayed catch up again from the new connection, which
    // asks again for the task's browser they watched.
    expect(air.view().caughtUp).toBeGreaterThan(caughtUp);
    await air.until(() => pro.pages.log.at(-1) === "+t1");
    pro.pages.paint("t1", "page-1");
    await air.until(() => seen.length === 1);
    expect(air.startCore).not.toHaveBeenCalled();
    // The same home: its windows stay open as they are.
    expect(air.restartWindows).not.toHaveBeenCalled();
    expect(air.view()).toMatchObject({
      name: "MacBook Pro",
      carriedOn: { at: expect.any(Number) },
    });
    expect(air.joined.left()).toBeNull();

    pro.pairing.remove(works.deviceId);
    await air.until(() => air.shell.thisMac().role === "home");
    expect(air.shell.thisMac()).toMatchObject({ left: { reason: "removed" } });
  });

  // INF-4931's plan, step 1: "while the gate is up and nothing has been done here, an address add
  // from another home turns the window into a view without a relaunch".
  it("follows along when its home adds it by its address while its first launch is still up", async () => {
    const pro = await otherMac({}, { joinsFromAnotherMac: true });
    const dataDir = workDir();
    const mini = shell(undefined, { dataDir });
    const firstRun = { gateOpen: true, firstTurnAt: null, untouched: true };
    mini.own.dispatch.mockImplementation((async (channel: string) =>
      channel === "inf:app:first-run" ? firstRun : { ownCore: channel }) as never);
    await mini.shell.start();
    expect(mini.shell.thisMac().role).toBe("home");
    const asked = () =>
      mini.own.dispatch.mock.calls.filter(([channel]) => channel === "inf:app:first-run").length;
    const before = asked();
    // Nothing has been added yet: it stays this computer's own first launch, and a poll with no
    // grant waiting asks its first mate nothing.
    expect(await mini.shell.followAdded()).toBe(false);
    expect(asked()).toBe(before);
    expect(mini.own.dispose).not.toHaveBeenCalled();

    // The home sets this computer up over SSH, which leaves the grant in its work folder.
    const grant = await claimLink(await pro.link("mac"), {
      kind: "mac",
      name: "Mac mini",
      user: sam,
    });
    new JoinedHome(dataDir).join(grant, Date.now());
    expect(await mini.shell.followAdded()).toBe(true);
    await mini.until(() => mini.shell.thisMac().role === "view");
    await mini.until(() => mini.view().contact === "in-reach");
    expect(mini.view()).toMatchObject({ name: "MacBook Pro", runsWork: true });
    // The empty first mate beside it stops, and the window starts over with no relaunch.
    expect(mini.own.dispose).toHaveBeenCalledTimes(1);
    expect(mini.restartWindows).toHaveBeenCalled();
    expect(mini.relaunch).not.toHaveBeenCalled();
    // A computer that was not open when the home added it opens as that home's view at once.
    const fresh = shell(undefined, { dataDir });
    await fresh.shell.start();
    expect(fresh.shell.thisMac().role).toBe("view");
    expect(fresh.startCore).not.toHaveBeenCalled();
  });

  it("does not follow along once something was done here, after a restart too", async () => {
    const pro = await otherMac({}, { joinsFromAnotherMac: true });
    const dataDir = workDir();
    const joinedDir = join(scratchDir("infinitary-shell-"), "joined");
    const mini = shell(joinedDir, { dataDir });
    // The person saved a sign-in or a project here, though the first launch is still up: its core
    // answers the gate open with no turn yet, and without `untouched`.
    mini.own.dispatch.mockImplementation((async (channel: string) =>
      channel === "inf:app:first-run"
        ? { gateOpen: true, firstTurnAt: null }
        : { ownCore: channel }) as never);
    await mini.shell.start();
    const grant = await claimLink(await pro.link("mac"), {
      kind: "mac",
      name: "Mac mini",
      user: sam,
    });
    new JoinedHome(dataDir).join(grant, Date.now());
    expect(await mini.shell.followAdded()).toBe(false);
    expect(mini.shell.thisMac().role).toBe("home");
    expect(mini.own.dispose).not.toHaveBeenCalled();
    expect(mini.shell.followsAdded()).toEqual({
      follows: true,
      joins: true,
      pastes: true,
      outside: false,
    });

    // The review of INF-5409: reopened with that grant still waiting, it stays its own first mate,
    // and a poll asks nothing more of it.
    await mini.shell.dispose();
    const again = shell(joinedDir, { dataDir });
    await again.shell.start();
    expect(again.shell.thisMac().role).toBe("home");
    expect(again.startCore).toHaveBeenCalledTimes(1);
    expect(await again.shell.followAdded()).toBe(false);
    expect(
      again.own.dispatch.mock.calls.filter(([channel]) => channel === "inf:app:first-run"),
    ).toEqual([]);
  });

  // The captain's choice on INF-4930: a grant that arrived while the window was closed opens it as
  // that home's view, as it always has, whatever was done here; only a window that kept its own
  // first mate beside that grant while it was open stays itself.
  it("opens over a grant that waited while it was closed unless it kept its own first mate beside it", async () => {
    const pro = await otherMac({}, { joinsFromAnotherMac: true });
    for (const note of ["none", "broken", "kept"] as const) {
      const dataDir = workDir();
      const grant = await claimLink(await pro.link("mac"), {
        kind: "mac",
        name: "Mac mini",
        user: sam,
      });
      new JoinedHome(dataDir).join(grant, Date.now());
      const joinedDir = join(scratchDir("infinitary-shell-"), "joined");
      mkdirSync(joinedDir, { recursive: true });
      // A note that cannot be read keeps nothing by itself.
      if (note === "broken") writeFileSync(join(joinedDir, "kept-own.json"), "{broken");
      if (note === "kept") new JoinedHome(joinedDir).keepOwn(grant.deviceId);
      const mini = shell(joinedDir, { dataDir });
      await mini.shell.start();
      if (note === "kept") {
        expect(mini.shell.thisMac().role).toBe("home");
        expect(mini.joined.read()).toBeNull();
        expect(mini.startCore).toHaveBeenCalledTimes(1);
      } else {
        expect(mini.shell.thisMac().role).toBe("view");
        expect(mini.joined.read()?.grant.deviceId).toBe(grant.deviceId);
        expect(mini.startCore).not.toHaveBeenCalled();
      }
      // It never asks a first mate whether anything was done here at its start.
      expect(
        mini.own.dispatch.mock.calls.filter(([channel]) => channel === "inf:app:first-run"),
      ).toEqual([]);
    }
  });

  // The review of INF-5409: a command with no window never opens a grant waiting in the work
  // folder, which the window beside it opens by following along, so the two never both take it and
  // the command never ends as a view for its service manager to start again.
  it("leaves a grant waiting to the window when it runs with no window", async () => {
    const pro = await otherMac({}, { joinsFromAnotherMac: true });
    const dataDir = workDir();
    const grant = await claimLink(await pro.link("mac"), {
      kind: "mac",
      name: "Mac mini",
      user: sam,
    });
    new JoinedHome(dataDir).join(grant, Date.now());
    const run = shell(undefined, { dataDir }, { headless: true });
    run.own.dispatch.mockImplementation((async (channel: string) =>
      channel === "inf:app:first-run"
        ? { gateOpen: true, firstTurnAt: null, untouched: true }
        : { ownCore: channel }) as never);
    await run.shell.start();
    expect(run.shell.thisMac().role).toBe("home");
    expect(run.shell.core()).not.toBeNull();
    expect(run.joined.read()).toBeNull();
    expect(run.own.dispose).not.toHaveBeenCalled();
    expect(
      run.own.dispatch.mock.calls.filter(([channel]) => channel === "inf:app:first-run"),
    ).toEqual([]);
  });

  // The review of INF-5409: the grant is kept before the switch, so a first mate whose connection
  // does not close cleanly still stops, and the window starts as that home's view.
  it("opens as the home's view when its own first mate does not stop cleanly", async () => {
    const pro = await otherMac({}, { joinsFromAnotherMac: true });
    const dataDir = workDir();
    const grant = await claimLink(await pro.link("mac"), {
      kind: "mac",
      name: "Mac mini",
      user: sam,
    });
    const mini = shell(undefined, { dataDir });
    mini.own.dispatch.mockImplementation((async (channel: string) =>
      channel === "inf:app:first-run"
        ? { gateOpen: true, firstTurnAt: null, untouched: true }
        : { ownCore: channel }) as never);
    await mini.shell.start();
    // Added while its first launch is up, it follows along.
    new JoinedHome(dataDir).join(grant, Date.now());
    mini.closeConnection.mockRejectedValueOnce(new Error("the connection did not close"));
    expect(await mini.shell.followAdded()).toBe(true);
    await mini.until(() => mini.shell.thisMac().role === "view");
    expect(mini.joined.read()?.grant.deviceId).toBe(grant.deviceId);
    // Its SSH connections and core still stop after the connection failed to close.
    expect(mini.own.stopSsh).toHaveBeenCalledTimes(1);
    expect(mini.own.dispose).toHaveBeenCalledTimes(1);
  });

  it("stays its own Firstmate when the work here only runs work", async () => {
    const pro = await otherMac({}, { joinsFromAnotherMac: true });
    const dataDir = workDir();
    // Another user on that Mac, or a Mac added before a Mac could do both.
    const grant = await claimLink(await pro.link("work"), {
      kind: "work",
      name: "Mini",
      user: sam,
    });
    new JoinedHome(dataDir).join(grant, Date.now());
    const mini = shell(undefined, { dataDir });
    await mini.shell.start();
    expect(mini.startCore).toHaveBeenCalledTimes(1);
    expect(mini.shell.thisMac()).toEqual({ role: "home", left: null });
  });
});

/**
 * A view's notifications (docs/view.md, "Notifications"): the other Mac's
 * cards reach this Mac's Notification Center as they reach that Mac's, while
 * this Mac's window is in the background and that Mac's own switch is on.
 */
describe("notifications on a view of another Mac", () => {
  /** This Mac, joined to the other and in reach, having read what it shows. */
  async function joined(pro: Awaited<ReturnType<typeof otherMac>>) {
    const air = shell();
    await air.shell.start();
    await air.shell.join(await pro.link());
    await air.until(() => air.view().contact === "in-reach");
    await air.until(() => pro.asked.includes("inf:cards:list"));
    // Asked after that read on the same connection, so answered after it too.
    await air.shell.dispatch("inf:app:healthcheck", []);
    return air;
  }
  const heard = (air: ReturnType<typeof shell>, id: string) =>
    air.until(() =>
      air.pushes.some(
        (push) =>
          push.channel === "inf:cards" && (push.payload as Card[]).some((card) => card.id === id),
      ),
    );

  it("posts the other Mac's new card as that Mac does, only while this window is in the background", async () => {
    const pro = await otherMac();
    const old = shown("old", { title: "Already there" });
    pro.show([old]);
    const air = await joined(pro);
    // What the other Mac's own notifier makes of the same pushes.
    const there: { title: string; body: string }[] = [];
    const home = new CardNotifier({
      enabled: () => true,
      focused: () => false,
      show: (notification) => there.push(notification),
    });
    home.observe(pro.stage.cards);

    const decision = shown("decision", {
      title: "Two ways to fix the flaky test",
      body: "<p>Mock the clock, or await the queue.</p><p>The second is smaller.</p>",
      actions: [{ id: "queue", label: "Await the queue", default: true }],
    });
    // Its card rides along, so a click opens that card (INF-4243's plan, piece 5).
    // A view reads no task record: the card's own title names it, with no project.
    const decisionText = "Two ways to fix the flaky test\nMock the clock, or await the queue.";
    pro.show([old, decision]);
    home.observe(pro.stage.cards);
    await air.until(() => air.notified.length === 1);
    expect(air.notified).toEqual([
      {
        kind: "card",
        title: m.uiCardKindDecision(),
        body: decisionText,
        cardId: "decision",
      },
    ]);
    expect(air.notified).toEqual(there);

    const report = shown("report", { title: "Tests fixed", body: "<p>All green.</p>" });
    pro.show([old, decision, report]);
    home.observe(pro.stage.cards);
    await air.until(() => air.notified.length === 2);
    expect(air.notified[1]).toEqual({
      kind: "card",
      title: m.uiCardKindNote(),
      body: "Tests fixed\nAll green.",
      cardId: "report",
    });
    expect(air.notified).toEqual(there);
    pro.show([old, decision, { ...report, body: "<p>All green, checked again.</p>" }]);
    home.observe(pro.stage.cards);
    await air.shell.dispatch("inf:app:healthcheck", []);
    expect(air.notified).toHaveLength(2);
    expect(air.notified).toEqual(there);

    // With this Mac's window in front, the person is looking at it already.
    air.window.focused = true;
    pro.show([...pro.stage.cards, shown("seen-here")]);
    await heard(air, "seen-here");
    expect(air.notified).toHaveLength(2);
    expect(air.notified.map((notification) => notification.body.split("\n")[0])).not.toContain(
      "Already there",
    );
  });

  it("follows the other Mac's own Notifications switch", async () => {
    const pro = await otherMac();
    const air = await joined(pro);
    pro.stage.notifications = false;
    pro.show([shown("quiet", { title: "Turned off there" })]);
    await air.until(
      () =>
        pro.asked.filter((channel) => channel === "inf:settings:notifications:get").length === 1,
    );
    pro.stage.notifications = true;
    pro.show([...pro.stage.cards, shown("loud", { title: "Turned on there" })]);
    await air.until(() => air.notified.length === 1);
    // Asked in order on one connection: the first card's answer came first.
    expect(air.notified.map((notification) => notification.body.split("\n")[0])).toEqual([
      "Turned on there",
    ]);
  });

  it("posts a card that became ready while the connection dropped, and treats a full read as old news", async () => {
    const pro = await otherMac();
    const air = await joined(pro);
    // This Mac's socket drops; the other Mac keeps numbering what it misses.
    air.sockets.at(-1)?.terminate();
    pro.show([shown("while-away", { title: "Born while away" })]);
    await air.until(() => air.notified.length === 1);
    expect(air.notified[0]?.body.split("\n")[0]).toBe("Born while away");

    // Firstmate restarts there with a card this Mac never heard: it reads
    // everything again, and what it reads is old news, as at the other Mac.
    await pro.quit();
    await air.until(() => air.view().contact === "closed");
    pro.stage.cards = [...pro.stage.cards, shown("restored", { title: "Restored there" })];
    pro.restart();
    await air.until(() => air.view().contact === "in-reach");
    await air.until(() => pro.asked.filter((channel) => channel === "inf:cards:list").length === 2);
    await air.shell.dispatch("inf:app:healthcheck", []);
    pro.show([...pro.stage.cards, shown("after", { title: "After the restart" })]);
    await air.until(() => air.notified.length === 2);
    expect(air.notified.map((notification) => notification.body.split("\n")[0])).toEqual([
      "Born while away",
      "After the restart",
    ]);
  });
});

// The several first mates plan (docs/view.md, "Several first mates"): a
// desktop keeps several first mates and shows one at a time, its own core
// never stops, and Leave acts on one.
describe("several first mates on one computer", () => {
  /** A first mate here that was used, so a join keeps it instead of starting over as a view. */
  function used(work?: ShellOptions["work"]) {
    const air = shell(undefined, work);
    // The stand-in core's own answers, but for a first mate that already did something.
    air.own.dispatch.mockImplementation(async (channel) =>
      channel === "inf:app:first-run"
        ? { gateOpen: true, firstTurnAt: Date.UTC(2026, 10, 2), untouched: false }
        : { ownCore: channel },
    );
    return air;
  }

  it("joins another first mate beside its own, which keeps running, and switches between them", async () => {
    const pro = await otherMac({}, { joinsFromAnotherMac: true });
    const air = used();
    await air.shell.start();
    await expect(air.shell.join(await pro.link("mac"))).resolves.toEqual({ ok: true });
    await air.until(() => air.view().contact === "in-reach");
    // Its own core keeps running, and the other first mate lists it as a computer that only controls.
    expect(air.own.dispose).not.toHaveBeenCalled();
    expect(air.shell.core()).toBe(air.own.core);
    expect(pro.pairing.list().map(({ name, kind }) => ({ name, kind }))).toEqual([
      { name: "MacBook Air", kind: "view" },
    ]);
    const kept = air.shell.firstMatesView();
    const id = kept.shown;
    expect(kept.rows).toEqual([
      expect.objectContaining({ id: OWN_FIRST_MATE, name: "MacBook Air", own: true }),
      expect.objectContaining({
        id,
        name: "MacBook Pro",
        reach: "shown",
        runsWork: false,
        listedAsWork: false,
      }),
    ]);
    expect(await air.shell.dispatch("inf:app:healthcheck", [])).toMatchObject({
      platform: "other-os",
    });
    // The window shows that one alone: its own first mate's pushes about its work stay out of it.
    const ownDeck = ownCards();
    const ownDraft: CardDraft = {
      cardId: ownDeck[0]?.id ?? "",
      revision: 1,
      answers: [],
      words: "Update it tonight",
      notes: [],
    };
    // This computer keeps no standby copy of its own first mate yet.
    const ownStandbys: StandbyViews = { standbys: [] };
    air.own.core.events.emit("inf:cards", ownDeck);
    air.own.core.events.emit("inf:cards:draft", ownDraft);
    air.own.core.events.emit("inf:standby:views", ownStandbys);
    expect(
      air.pushes.filter(
        ({ payload }) => payload === ownDeck || payload === ownDraft || payload === ownStandbys,
      ),
    ).toEqual([]);

    // Its own first mate's cards are notifications while another is shown; a click shows it.
    air.window.focused = true;
    expect(air.shell.ownNotifications.focused()).toBe(false);
    air.shell.ownNotifications.show({ title: "Own card", body: "Ready", cardId: "c1" });
    const posted = air.notified.at(-1) as { opening?: () => Promise<boolean> };
    await expect(posted.opening?.()).resolves.toBe(true);
    expect(air.shell.thisMac()).toMatchObject({ role: "home" });
    expect(await air.shell.dispatch("inf:app:healthcheck", [])).toEqual({
      ownCore: "inf:app:healthcheck",
    });
    expect(air.shell.ownNotifications.focused()).toBe(true);
    // Shown again, its own pushes reach the window.
    air.own.core.events.emit("inf:cards", ownDeck);
    expect(air.pushes.at(-1)).toEqual({ channel: "inf:cards", payload: ownDeck });

    await expect(air.shell.show(id)).resolves.toBe(true);
    await air.until(() => air.view().contact === "in-reach");
    expect(air.own.dispose).not.toHaveBeenCalled();
    // The window opens on the first mate it showed last.
    const again = shell(air.joined.folder());
    await again.shell.start();
    expect(again.shell.firstMatesView().shown).toBe(id);
  });

  it("says whether a join keeps the others, as the join then does: not at an untouched first launch, and once its own first mate was used", async () => {
    const fresh = shell();
    await fresh.shell.start();
    await expect(fresh.shell.readFirstMates()).resolves.toMatchObject({ keeps: false });
    const air = used();
    await air.shell.start();
    await expect(air.shell.readFirstMates()).resolves.toMatchObject({ keeps: true });
  });

  it("leaves one first mate and keeps every other's grant, showing the one shown before", async () => {
    const pro = await otherMac();
    const studio = await otherMac();
    const air = used();
    await air.shell.start();
    await air.shell.join(await pro.link("mac"));
    await air.until(() => air.view().contact === "in-reach");
    const proId = air.shell.firstMatesView().shown;
    await air.shell.join(await studio.link("mac"));
    await air.until(() => air.shell.firstMatesView().shown !== proId);
    await air.until(() => air.view().contact === "in-reach");
    const proGrant = air.shell.firstMatesView().rows.find((row) => row.id === proId);
    expect(proGrant).toBeDefined();

    await air.shell.leave();
    expect(studio.pairing.list()).toEqual([]);
    expect(pro.pairing.list().map((device) => device.name)).toEqual(["MacBook Air"]);
    expect(air.shell.firstMatesView()).toMatchObject({
      shown: proId,
      rows: [{ id: OWN_FIRST_MATE }, { id: proId }],
    });
    await air.until(() => air.view().contact === "in-reach");
    expect(air.own.dispose).not.toHaveBeenCalled();

    // Leaving the last one shows its own again, with no first launch.
    await air.shell.leave();
    expect(pro.pairing.list()).toEqual([]);
    expect(air.shell.thisMac()).toMatchObject({ role: "home", left: null });
    expect(air.shell.firstMatesView().rows).toEqual([
      expect.objectContaining({ id: OWN_FIRST_MATE }),
    ]);
    expect(air.own.dispose).not.toHaveBeenCalled();
  });

  it("joins a first mate from before that refuses to hear it only controls as before, and sets no work up here", async () => {
    // From another Mac, where a link for a Mac joins as one that runs work too.
    const pro = await otherMac({}, { joinsFromAnotherMac: true });
    const claim = pro.pairing.claim.bind(pro.pairing);
    const heard: unknown[] = [];
    // An older first mate's strict request knows no `controls`.
    pro.pairing.claim = (body, on) => {
      heard.push(body);
      return typeof body === "object" && body !== null && "controls" in body
        ? {
            ok: false,
            refused: "malformed",
            reason: "That request is not one this first mate reads.",
          }
        : claim(body, on);
    };
    // This computer could run work: the background that would start it, and the work folder.
    const dataDir = join(scratchDir("infinitary-shell-work-"), "work");
    // The run the background starts takes the work folder, as a real one does.
    const background = vi.fn(async () => {
      lockFolder(dataDir);
      return "running" as const;
    });
    const air = used({ dataDir, background });
    await air.shell.start();
    await expect(air.shell.join(await pro.link("mac"))).resolves.toEqual({ ok: true });
    await air.until(() => air.view().contact === "in-reach");
    expect(heard).toEqual([
      expect.objectContaining({ controls: true }),
      expect.not.objectContaining({ controls: true }),
    ]);
    expect(pro.pairing.list().map(({ kind }) => kind)).toEqual(["mac"]);
    const row = air.shell.firstMatesView().rows.find((each) => !each.own);
    expect(row).toMatchObject({ runsWork: false, listedAsWork: true });
    expect(air.own.dispose).not.toHaveBeenCalled();
    // Its work is never set up here: nothing starts it, and the work folder keeps no grant.
    await air.shell.checkWork();
    expect(background).not.toHaveBeenCalled();
    expect(new JoinedHome(dataDir).read()).toBeNull();
  });

  // The plan's piece 2, "Hear every kept first mate's cards on a computer": "a background link to
  // each kept first mate not shown. Each says its window is not in front, and says truthfully
  // whether someone is here." and "showing a connected one needs no new dial".
  it("keeps a link to the first mate not shown, from the start, which hears the window is not in front and whether someone is here, and shows it with no new dial", async () => {
    const pro = await otherMac();
    const air = used();
    await air.shell.start();
    await air.shell.join(await pro.link("mac"));
    await air.until(() => air.view().contact === "in-reach");
    const proId = air.shell.firstMatesView().shown;
    // Shown, it hears the window come to the front, and someone here with it (a computer that cannot tell).
    air.shell.windowFront(true);
    await air.until(() => pro.lastSaid("inf:window:front") === true);
    await air.until(() => pro.lastSaid("inf:window:someone-here") === true);
    const dials = air.sockets.length;

    await air.shell.show(OWN_FIRST_MATE);
    // In the background its link stays open, and it hears the window is not its own.
    await air.until(() => pro.lastSaid("inf:window:front") === false);
    expect(air.sockets).toHaveLength(dials);
    expect(air.shell.firstMatesView().rows.find((row) => row.id === proId)?.reach).toBe("answers");
    const fronts = pro.windowSaid.filter(({ channel }) => channel === "inf:window:front").length;
    // The window coming to the front again is this computer's own first mate's: the other hears nothing of it.
    air.shell.windowFront(false);
    air.shell.windowFront(true);
    await air.until(
      () =>
        pro.windowSaid.filter(({ channel }) => channel === "inf:window:someone-here").at(-1)
          ?.said === true &&
        pro.windowSaid.filter(({ channel }) => channel === "inf:window:someone-here").length >= 3,
    );
    expect(pro.windowSaid.filter(({ channel }) => channel === "inf:window:front")).toHaveLength(
      fronts,
    );
    // Whether someone is here, it hears each change of, shown or not.
    air.shell.windowFront(false);
    await air.until(() => pro.lastSaid("inf:window:someone-here") === false);
    air.shell.windowFront(true);
    await air.until(() => pro.lastSaid("inf:window:someone-here") === true);
    expect(pro.lastSaid("inf:window:front")).toBe(false);

    // Shown again over the link already open: no new dial, and it hears the window is in front.
    await air.shell.show(proId);
    await air.until(() => pro.lastSaid("inf:window:front") === true);
    expect(air.sockets).toHaveLength(dials);
    expect(air.view()).toMatchObject({ contact: "in-reach", name: "MacBook Pro" });

    // At the app's next start, showing its own first mate, it opens the link to it unshown.
    await air.shell.show(OWN_FIRST_MATE);
    await air.shell.dispose();
    const again = shell(air.joined.folder());
    await again.shell.start();
    expect(again.shell.firstMatesView().shown).toBe(OWN_FIRST_MATE);
    await again.until(
      () => again.shell.firstMatesView().rows.find((row) => row.id === proId)?.reach === "answers",
    );
    expect(again.sockets).toHaveLength(1);
  });

  // Formal verification, bounded check, of the plan's piece 2: "a background link to each kept
  // first mate not shown. Each says its window is not in front". Rule: after any order of the
  // window coming to the front or leaving it and switches between the first mates kept, each
  // kept first mate's last word heard is that the window is in front exactly when it is the one
  // shown and the window is in front. Every order of four such steps, checked after each step,
  // so every shorter order is checked too, on the real shell and links over stand-in connections.
  it("tells only the shown first mate the window is in front, after every order of up to four front changes and switches", async () => {
    const steps = ["front", "back", OWN_FIRST_MATE, "pro", "studio"] as const;
    const orders: (typeof steps)[number][][] = [[]];
    for (let depth = 0; depth < 4; depth++)
      orders.splice(
        0,
        orders.length,
        ...orders.flatMap((order) => steps.map((step) => [...order, step])),
      );
    expect(orders).toHaveLength(625);
    // Grants as a pairing claim saves them, each from a home of its own, never dialed here.
    const device = createKeyIdentity("MacBook Air");
    const grant = (deviceId: string, n: number) =>
      deviceGrantSchema.parse({
        at: `192.168.1.${10 + n}:47615`,
        homeKey: createKeyIdentity(`Home ${n}`).pin,
        deviceId,
        kind: "view",
        key: device.key,
        cert: device.cert,
      });
    const grants = { pro: grant("pro", 1), studio: grant("studio", 2) };
    for (const order of orders) {
      // What each kept first mate heard of the window's front, by its device's id on that first mate.
      const heardFront = new Map<string, boolean>();
      const dir = join(scratchDir("infinitary-shell-front-"), "joined");
      const list = new FirstMates(dir);
      const ids = {
        pro: list.add(grants.pro, 1, "MacBook Pro"),
        studio: list.add(grants.studio, 2, "Studio"),
      };
      list.show(OWN_FIRST_MATE, 3);
      const air = shell(dir, undefined, {
        view: {
          link: (options) => ({
            start: () => {},
            state: () => ({
              contact: "in-reach",
              access: "full",
              homeVersion: PROTOCOL_VERSION,
              homeChanges: [...CONTRACT_CHANGES.names],
              name: null,
              takesWork: null,
              onHomeMac: null,
              heardAt: null,
              removed: false,
            }),
            invoke: (async (channel: string, args: unknown[]) => {
              if (channel === "inf:window:front")
                heardFront.set(options.grant.deviceId, args[0] === true);
              if (channel === "inf:cards:list") return [];
              return { ok: true };
            }) as never,
            leave: async () => true,
            close: () => {},
          }),
        },
      });
      await air.shell.start();
      let inFront = false;
      let shownNow: string = OWN_FIRST_MATE;
      for (const step of order) {
        if (step === "front" || step === "back") {
          inFront = step === "front";
          air.shell.windowFront(inFront);
        } else {
          shownNow = step === OWN_FIRST_MATE ? step : ids[step];
          await air.shell.show(shownNow);
        }
        for (const [name, id] of Object.entries(ids))
          expect(heardFront.get(name) ?? false, `${order.join(" ")}: ${name} after ${step}`).toBe(
            id === shownNow && inFront,
          );
      }
      await air.shell.dispose();
    }
  }, 120_000);

  // The plan's piece 2: "Reach marks come from the live links".
  it("reads whether a first mate not shown answers from its live link", async () => {
    const pro = await otherMac();
    const air = used();
    await air.shell.start();
    await air.shell.join(await pro.link("mac"));
    await air.until(() => air.view().contact === "in-reach");
    const proId = air.shell.firstMatesView().shown;
    await air.shell.show(OWN_FIRST_MATE);
    const reach = () => air.shell.firstMatesView().rows.find((row) => row.id === proId)?.reach;
    await air.until(() => reach() === "answers");
    await pro.quit();
    await air.until(() => reach() === "not-answering");
    // Each change reaches the window's list as a push.
    expect(
      air.pushes
        .filter(({ channel }) => channel === "inf:devices:first-mates")
        .map(
          ({ payload }) => (payload as FirstMatesView).rows.find((row) => row.id === proId)?.reach,
        )
        .at(-1),
    ).toBe("not-answering");
    pro.restart();
    await air.until(() => reach() === "answers");
  });

  // The plan's piece 2: "Its cards post here under that first mate's own Notifications switch,
  // its name as the subtitle while more than one is kept. A click shows that first mate, then
  // opens its card at the front."
  it("posts the first mate not shown's new card here under its own switch, named, and a click shows it", async () => {
    const pro = await otherMac();
    const old = shown("old", { title: "Already there" });
    pro.show([old]);
    const air = used();
    await air.shell.start();
    await air.shell.join(await pro.link("mac"));
    await air.until(() => air.view().contact === "in-reach");
    const proId = air.shell.firstMatesView().shown;
    await air.shell.show(OWN_FIRST_MATE);
    // The window is in front, showing this computer's own first mate.
    air.window.focused = true;
    const restarts = air.restartWindows.mock.calls.length;

    pro.show([old, shown("report", { title: "Tests fixed", body: "<p>All green.</p>" })]);
    await air.until(() => air.notified.length === 1);
    expect(air.notified[0]).toMatchObject({
      title: m.uiCardKindNote(),
      subtitle: "MacBook Pro",
      body: "Tests fixed\nAll green.",
      cardId: "report",
    });
    // Nothing of its stage reaches the window, which shows another first mate.
    expect(
      air.pushes.filter(
        ({ channel, payload }) =>
          channel === "inf:cards" &&
          Array.isArray(payload) &&
          payload.some((card: Card) => card.id === "report"),
      ),
    ).toEqual([]);

    // Its switch off, it posts nothing here.
    pro.stage.notifications = false;
    pro.show([...pro.stage.cards, shown("quiet", { title: "Not now" })]);
    await air.until(
      () => pro.asked.filter((asked) => asked === "inf:settings:notifications:get").length >= 2,
    );
    await air.shell.dispatch("inf:app:healthcheck", []);
    expect(air.notified).toHaveLength(1);

    // A click shows that first mate, and the windows start over to take its card.
    const posted = air.notified[0] as { opening?: () => Promise<boolean> };
    await expect(posted.opening?.()).resolves.toBe(true);
    expect(air.shell.firstMatesView().shown).toBe(proId);
    expect(air.restartWindows.mock.calls.length).toBeGreaterThan(restarts);
    expect(air.view()).toMatchObject({ name: "MacBook Pro" });
  });

  // The plan's piece 2: "A removal heard on a background link forgets that one alone."
  it("forgets a first mate not shown that removed this computer, and keeps every other", async () => {
    const pro = await otherMac();
    const studio = await otherMac();
    const air = used();
    await air.shell.start();
    await air.shell.join(await pro.link("mac"));
    await air.until(() => air.view().contact === "in-reach");
    const proId = air.shell.firstMatesView().shown;
    await air.shell.join(await studio.link("mac"));
    await air.until(() => air.shell.firstMatesView().shown !== proId);
    await air.until(() => air.view().contact === "in-reach");
    const studioId = air.shell.firstMatesView().shown;
    const studioGrant = air.shell.firstMates.store(studioId).read();
    await air.until(
      () => air.shell.firstMatesView().rows.find((row) => row.id === proId)?.reach === "answers",
    );
    const restarts = air.restartWindows.mock.calls.length;

    // MacBook Pro takes this computer off its list while the window shows Studio.
    const [device] = pro.pairing.list();
    expect(device).toBeDefined();
    pro.pairing.remove(device?.id ?? "");
    await air.until(() => air.shell.firstMatesView().rows.every((row) => row.id !== proId));
    expect(air.shell.firstMatesView()).toMatchObject({
      shown: studioId,
      rows: [{ id: OWN_FIRST_MATE }, { id: studioId }],
    });
    // Studio's grant and link stay as they were, and the window did not start over.
    expect(air.shell.firstMates.store(studioId).read()).toEqual(studioGrant);
    expect(air.view()).toMatchObject({ contact: "in-reach" });
    expect(air.restartWindows.mock.calls.length).toBe(restarts);
    expect(studio.pairing.list().map((each) => each.name)).toEqual(["MacBook Air"]);
  });
});
