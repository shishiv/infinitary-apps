import type { QuotaWindowView } from "@shared/quota";
import type { ManagedAuth } from "../auth";
import { type QuotaHttp, requestHeaders } from "../http";
import { asNumber, asRecord, asString, clampPercent } from "../json";
import {
  CREDENTIAL_UNAVAILABLE,
  failureFromResponse,
  type ProviderOutcome,
  succeeded,
} from "../outcome";
import { buildWindow, monthBefore, parseTimestamp } from "../pace";

/**
 * Kiro's monthly credits, read from the usage endpoint the Kiro client
 * reads (`getUsageLimits` on CodeWhisperer, undocumented), with the access
 * token and profile kiro-cli saved in the account's own store
 * (src/core/kiro/kiroStore.ts). The answer's `usageBreakdownList` holds a
 * `CREDIT` meter: `currentUsageWithPrecision` credits used of
 * `usageLimitWithPrecision`, until `nextDateReset` (epoch seconds). An
 * answer this reader does not recognize is `schema_unrecognized`, never an
 * invented window.
 */
export const KIRO_USAGE_URL = "https://codewhisperer.us-east-1.amazonaws.com/getUsageLimits";

/** The request the Kiro client sends for the credits meter, for one profile. */
export function kiroUsageUrl(
  profileArn: string | undefined,
  base: string = KIRO_USAGE_URL,
): string {
  const url = new URL(base);
  url.searchParams.set("origin", "AI_EDITOR");
  url.searchParams.set("resourceType", "AGENTIC_REQUEST");
  url.searchParams.set("isEmailRequired", "true");
  if (profileArn) url.searchParams.set("profileArn", profileArn);
  return url.toString();
}

export type KiroUsageParse =
  | { kind: "credits"; window: QuotaWindowView; plan?: string }
  /** A known answer with no credits meter in it. */
  | { kind: "empty" }
  | { kind: "unrecognized" };

/**
 * Read the answer: the share of the month's credits left is the one
 * `monthly` window, and the cycle runs from the same day a month before
 * the reset, as Copilot's does.
 */
export function parseKiroUsage(body: unknown, now: number): KiroUsageParse {
  const answer = asRecord(body);
  const meters = answer?.usageBreakdownList;
  if (!answer || !Array.isArray(meters)) return { kind: "unrecognized" };
  const meter = meters.map(asRecord).find((entry) => entry?.resourceType === "CREDIT");
  if (!meter) return { kind: "empty" };
  const limit = asNumber(meter.usageLimitWithPrecision) ?? asNumber(meter.usageLimit);
  const used = asNumber(meter.currentUsageWithPrecision) ?? asNumber(meter.currentUsage);
  if (limit === undefined || used === undefined || limit <= 0) return { kind: "unrecognized" };
  const resetsAtMs = parseTimestamp(meter.nextDateReset ?? answer.nextDateReset);
  const startsAtMs = resetsAtMs !== undefined ? monthBefore(resetsAtMs) : undefined;
  const cycle =
    resetsAtMs !== undefined && startsAtMs !== undefined
      ? { resetsAtMs, startsAtMs, windowSeconds: (resetsAtMs - startsAtMs) / 1000 }
      : {};
  const window = buildWindow({
    id: "monthly",
    label: "monthly",
    percentRemaining: clampPercent((100 * (limit - used)) / limit),
    ...cycle,
    now,
  });
  const plan = asString(asRecord(answer.subscriptionInfo)?.subscriptionTitle);
  return { kind: "credits", window, ...(plan ? { plan } : {}) };
}

export async function fetchKiroQuota(
  http: QuotaHttp,
  auth: ManagedAuth,
  now: number,
  usageUrl?: string,
): Promise<ProviderOutcome> {
  if (!auth.apiKey) return CREDENTIAL_UNAVAILABLE;
  const result = await http(kiroUsageUrl(auth.profileArn, usageUrl), {
    headers: requestHeaders(auth, { Accept: "application/json" }),
  });
  // A token the meter does not take answers 403, which is not a sign-in
  // verdict here (`failureFromResponse`): the store's own expiry is what
  // renews it (src/core/kiro/kiroStore.ts).
  if (!succeeded(result)) return failureFromResponse(result);
  const parsed = parseKiroUsage(result.json, now);
  if (parsed.kind === "unrecognized") {
    return { status: "unavailable", windows: [], reason: "schema_unrecognized" };
  }
  if (parsed.kind === "empty") {
    return { status: "not_measured", windows: [], reason: "no_window_read" };
  }
  return {
    status: "ok",
    windows: [parsed.window],
    ...(parsed.plan ? { plan: parsed.plan } : {}),
  };
}
