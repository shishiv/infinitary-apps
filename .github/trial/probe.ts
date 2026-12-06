import { execFileSync } from "node:child_process";
import { availableParallelism, totalmem } from "node:os";
import { PHONE_PIN, phoneSimulator, phoneXcode } from "../../scripts/phone-simulator.ts";
import { phoneLanes } from "../../scripts/phone-test-plan.ts";
const sh = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: "utf8" });
console.log(`processors=${availableParallelism()} memoryGiB=${(totalmem() / 1024 ** 3).toFixed(1)} lanes=${phoneLanes({ processors: availableParallelism(), memoryBytes: totalmem() })}`);
const xcode = sh("xcodebuild", ["-version"]);
console.log(xcode.trim());
try { phoneXcode(xcode); console.log("xcode-pin: ok"); } catch (error) { console.log(`xcode-pin: FAIL ${(error as Error).message}`); }
const catalog = JSON.parse(sh("xcrun", ["simctl", "list", "--json"]));
for (const device of Object.keys(PHONE_PIN.devices) as (keyof typeof PHONE_PIN.devices)[]) {
  try { const { kind, runtime } = phoneSimulator(catalog, device); console.log(`device-pin ${device}: ok ${kind.identifier} ${runtime.identifier} ${runtime.buildversion}`); }
  catch (error) { console.log(`device-pin ${device}: FAIL ${(error as Error).message}`); }
}
for (const runtime of catalog.runtimes) if (String(runtime.identifier).includes("iOS")) console.log(`runtime ${runtime.identifier} ${runtime.version} ${runtime.buildversion} available=${runtime.isAvailable}`);
for (const kind of catalog.devicetypes) if (/iPhone 1[6-9]|iPhone Duo|iPad Pro 11/.test(kind.name)) console.log(`devicetype ${kind.name} ${kind.identifier}`);
console.log(execFileSync("/bin/df", ["-h", "/", process.env.RUNNER_TEMP ?? "/tmp"], { encoding: "utf8" }).trim());
console.log(sh("/usr/sbin/sysctl", ["-n", "machdep.cpu.brand_string", "hw.memsize"]).trim());
console.log(sh("/usr/bin/sw_vers", []).trim());
// Trial only: when a pinned iOS build is missing but the same iOS version is here, point the pin at it so the timing
// still runs, and say so loudly; the answer then reports the mismatch.
if (process.argv.includes("--adapt")) {
  const { readFileSync, writeFileSync } = await import("node:fs");
  const file = new URL("../../scripts/phone-pin.json", import.meta.url);
  const pin = JSON.parse(readFileSync(file, "utf8"));
  let changed = false;
  for (const [device, devicePin] of Object.entries(pin.devices) as [string, { ios: string; iosBuild: string }][]) {
    const exact = catalog.runtimes.find((runtime: { identifier: string; version: string; buildversion: string; isAvailable: boolean }) => runtime.isAvailable && runtime.identifier.includes(".iOS-") && runtime.version === devicePin.ios && runtime.buildversion === devicePin.iosBuild);
    if (exact) continue;
    const near = catalog.runtimes.find((runtime: { identifier: string; version: string; buildversion: string; isAvailable: boolean }) => runtime.isAvailable && runtime.identifier.includes(".iOS-") && runtime.version === devicePin.ios);
    if (near) { console.log(`TRIAL-ADAPTED ${device}: iOS ${devicePin.ios} build ${devicePin.iosBuild} is missing; using ${near.buildversion}`); devicePin.iosBuild = near.buildversion; changed = true; }
    else console.log(`TRIAL-MISSING ${device}: no iOS ${devicePin.ios} simulator here`);
  }
  if (changed) writeFileSync(file, `${JSON.stringify(pin, null, 2)}\n`);
}
