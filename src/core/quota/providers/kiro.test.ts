import { describe, expect, it } from "vitest";
import type { QuotaHttp, QuotaRequest } from "../http";
import { fetchKiroQuota } from "./kiro";

/**
 * Kiro's credits meter (the captain's ask: show each Kiro account's credits
 * the way every other provider's allowance shows). CREDIT_METER and
 * LIVE_ANSWER are a live answer of a KIRO POWER account on 2026-12-09, its
 * `userInfo` replaced; REFUSED_ANSWER is the meter's live refusal of a
 * token it does not take.
 */
const NOW = Date.parse("2026-12-09T02:45:00Z");
const PROFILE = "arn:aws:codewhisperer:us-east-1:123456789012:profile/EXAMPLEPROFILE";

const CREDIT_METER = {
  addOnMetadata: null,
  bonuses: [],
  currency: "USD",
  currentOverages: 0,
  currentOveragesWithPrecision: 0.0,
  currentUsage: 0,
  currentUsageWithPrecision: 0.0,
  dimensionType: null,
  displayName: "Credit",
  displayNamePlural: "Credits",
  freeTrialInfo: null,
  nextDateReset: 1798761600.0,
  overageCap: 2500,
  overageCapWithPrecision: 2500.0,
  overageCharges: 0.0,
  overageCredits: [],
  overageRate: 0.04,
  resourceType: "CREDIT",
  unit: "INVOCATIONS",
  usageLimit: 10000,
  usageLimitWithPrecision: 10000.0,
};

const LIVE_ANSWER = {
  daysUntilReset: 0,
  limits: [],
  nextDateReset: 1798761600.0,
  overageConfiguration: { overageLimit: null, overageStatus: "DISABLED" },
  subscriptionInfo: {
    overageCapability: "OVERAGE_CAPABLE",
    subscriptionManagementTarget: "MANAGE",
    subscriptionTitle: "KIRO POWER",
    type: "Q_DEVELOPER_STANDALONE_POWER",
    upgradeCapability: "UPGRADE_INCAPABLE",
  },
  totalUsage: null,
  usageBreakdown: null,
  usageBreakdownList: [CREDIT_METER],
  userInfo: { email: "person@example.test", userId: "example-user" },
};

/** The live answer with `meter` in place of its credits meter. */
function answerWith(meter: Record<string, unknown>): Record<string, unknown> {
  return { ...LIVE_ANSWER, usageBreakdownList: [meter] };
}

/** The live answer once `used` of the month's 10,000 credits are spent. */
function answerAfter(used: number): Record<string, unknown> {
  return answerWith({
    ...CREDIT_METER,
    currentUsage: Math.round(used),
    currentUsageWithPrecision: used,
  });
}

const REFUSED_ANSWER = { message: "The bearer token included in the request is invalid." };

function stubHttp(answer: Awaited<ReturnType<QuotaHttp>>): {
  http: QuotaHttp;
  calls: { url: string; init: QuotaRequest }[];
} {
  const calls: { url: string; init: QuotaRequest }[] = [];
  return {
    calls,
    http: async (url, init) => {
      calls.push({ url, init });
      return answer;
    },
  };
}

const SIGNED_IN = { apiKey: "kiro-access", usingOAuth: true, profileArn: PROFILE };

async function readingOf(json: unknown) {
  return fetchKiroQuota(stubHttp({ status: 200, json }).http, SIGNED_IN, NOW);
}

describe("fetchKiroQuota", () => {
  it("asks the meter the Kiro client asks, for the account's own profile, with its access token", async () => {
    const { http, calls } = stubHttp({ status: 200, json: LIVE_ANSWER });
    await fetchKiroQuota(http, SIGNED_IN, NOW);
    const asked = calls.map((call) => {
      const url = new URL(call.url);
      return {
        endpoint: `${url.origin}${url.pathname}`,
        query: Object.fromEntries(url.searchParams),
        init: call.init,
      };
    });
    expect(asked).toEqual([
      {
        endpoint: "https://codewhisperer.us-east-1.amazonaws.com/getUsageLimits",
        query: {
          origin: "AI_EDITOR",
          resourceType: "AGENTIC_REQUEST",
          isEmailRequired: "true",
          profileArn: PROFILE,
        },
        init: { headers: { Accept: "application/json", Authorization: "Bearer kiro-access" } },
      },
    ]);
  });

  it("reads the month's credits as one monthly window of the share left, until the reset", async () => {
    const fresh = await readingOf(LIVE_ANSWER);
    expect(fresh).toMatchObject({ status: "ok", plan: "KIRO POWER" });
    expect(fresh.windows).toEqual([
      expect.objectContaining({
        id: "monthly",
        label: "monthly",
        percentRemaining: 100,
        // 2027-01-01T00:00Z, a cycle from 2026-12-01T00:00Z: 31 days.
        resetsAtMs: Date.parse("2027-01-01T00:00:00Z"),
        startsAtMs: Date.parse("2026-12-01T00:00:00Z"),
        windowSeconds: 31 * 86_400,
        pace: "behind",
      }),
    ]);
    // 8,765.44 of 10,000 credits left.
    expect((await readingOf(answerAfter(1234.56))).windows[0]?.percentRemaining).toBeCloseTo(
      87.6544,
      6,
    );
    expect((await readingOf(answerAfter(10_250))).windows[0]?.percentRemaining).toBe(0);
  });

  it("keeps the share left of an answer that names no reset, with no cycle invented for it", async () => {
    const { nextDateReset: _meterReset, ...undated } = CREDIT_METER;
    const { nextDateReset: _answerReset, ...answer } = LIVE_ANSWER;
    const reading = await readingOf({ ...answer, usageBreakdownList: [undated] });
    expect(reading.status).toBe("ok");
    expect(reading.windows).toEqual([{ id: "monthly", label: "monthly", percentRemaining: 100 }]);
  });

  it("never asks for a sign-in when the meter refuses the token: a 403 is not knowing", async () => {
    const outcome = await fetchKiroQuota(
      stubHttp({ status: 403, json: REFUSED_ANSWER }).http,
      SIGNED_IN,
      NOW,
    );
    expect(outcome).toEqual({ status: "unavailable", windows: [], reason: "http_403" });
  });

  it("invents no window from an answer it does not know, and none from one with no credits meter", async () => {
    const unknown = { status: "unavailable", windows: [], reason: "schema_unrecognized" };
    expect(await readingOf({})).toEqual(unknown);
    const { usageLimit: _limit, usageLimitWithPrecision: _precise, ...unbounded } = CREDIT_METER;
    expect(await readingOf(answerWith(unbounded))).toEqual(unknown);
    expect(await readingOf({ ...LIVE_ANSWER, usageBreakdownList: [] })).toEqual({
      status: "not_measured",
      windows: [],
      reason: "no_window_read",
    });
  });

  it("sends nothing without an access token", async () => {
    const { http, calls } = stubHttp({ status: 200, json: LIVE_ANSWER });
    const outcome = await fetchKiroQuota(http, { usingOAuth: true, profileArn: PROFILE }, NOW);
    expect(outcome).toMatchObject({ status: "unavailable", reason: "credential_unavailable" });
    expect(calls).toEqual([]);
  });
});
