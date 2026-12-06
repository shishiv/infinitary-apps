import type { FirstMatesView } from "@shared/firstMates";
import * as m from "@shared/i18n/messages.generated";
import { expect, test } from "vitest";
import { fakeBridge } from "./bridge";
import { ADDRESSES, openDevices, shown, unansweredOf } from "./devicesTab";
import { freshHome } from "./freshHome";
import { openSize, openWindow } from "./window";

/**
 * Settings -> Devices, Your first mates (design skill components/devices/
 * DevicesTab, "Your first mates"). The captain's ask: "make the distinction
 * between the active one and inactive one more clear". The row the window
 * shows is the only one tinted and the only dot that glows, and the rows it
 * does not show still say how they answer from here by their dot's color.
 */

const FIRST_MATES: FirstMatesView = {
  shown: "own",
  rows: [
    {
      id: "own",
      name: "Mac mini",
      own: true,
      reach: "shown",
      runsWork: false,
      listedAsWork: false,
    },
    {
      id: "pro",
      name: "MacBook Pro",
      own: false,
      reach: "answers",
      runsWork: false,
      listedAsWork: false,
    },
    {
      id: "studio",
      name: "Mac Studio",
      own: false,
      reach: "not-answering",
      runsWork: false,
      listedAsWork: false,
    },
  ],
  joinsByAddress: true,
  keeps: true,
};

/** A token as the page resolves it, read off a probe so no color is typed here. */
function token(property: "color" | "background-color", name: string): string {
  const probe = document.createElement("span");
  probe.style.setProperty(property, `var(${name})`);
  document.body.append(probe);
  const value = getComputedStyle(probe).getPropertyValue(property);
  probe.remove();
  return value;
}

const row = (id: string) =>
  document.querySelector<HTMLElement>(`[data-first-mate-row="${id}"]`) as HTMLElement;
const dot = (id: string) => getComputedStyle(row(id).querySelector(".fm-devices-dot") as Element);
const reachWords = (id: string) => row(id).querySelector(".fm-first-mate-reach") as HTMLElement;

test("only the shown first mate's row is lit, and the others still say how they answer", async () => {
  const bridge = fakeBridge(freshHome());
  bridge.answer("inf:devices:first-mates", FIRST_MATES);
  bridge.answer("inf:devices:list", []);
  bridge.answer("inf:devices:addresses", ADDRESSES);
  bridge.answer("inf:devices:sign-ins", []);
  bridge.answer("inf:devices:nearby", { state: "off", user: null, macs: [] });
  await openSize();
  await openWindow(bridge);
  await openDevices();
  await shown('[data-first-mate-row="studio"]');

  const transparent = "rgba(0, 0, 0, 0)";
  expect(getComputedStyle(row("own")).backgroundColor, "the shown row's tint").toBe(
    token("background-color", "--accent-dim"),
  );
  expect(getComputedStyle(row("pro")).backgroundColor, "an answering row has none").toBe(
    transparent,
  );
  expect(getComputedStyle(row("studio")).backgroundColor, "a row not answering has none").toBe(
    transparent,
  );

  expect(dot("own").boxShadow, "the shown row's dot glows").not.toBe("none");
  expect(dot("pro").boxShadow, "an answering row's dot does not glow").toBe("none");
  expect(dot("studio").boxShadow, "a row not answering does not glow").toBe("none");

  expect(dot("pro").backgroundColor, "answers from here").toBe(token("background-color", "--ok"));
  expect(dot("studio").backgroundColor, "does not answer from here").toBe(
    token("background-color", "--warn"),
  );

  expect(reachWords("own").textContent).toBe(m.devicesFirstMatesShownNow());
  expect(getComputedStyle(reachWords("own")).color, "Shown now is lit").toBe(
    token("color", "--accent"),
  );
  expect(getComputedStyle(reachWords("pro")).color, "Answers now is not").not.toBe(
    token("color", "--accent"),
  );
  expect(unansweredOf(bridge)).toEqual([]);
});
