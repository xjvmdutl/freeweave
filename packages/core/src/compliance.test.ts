import { describe, expect, it } from "vitest";
import { ComplianceError, registerAccount, tosReviewIssues } from "./compliance.js";
import { pg } from "./fixtures.test-helpers.js";

describe("registerAccount (one account per provider)", () => {
  it("accepts the first key and re-registering the same account", () => {
    const a = registerAccount({}, { provider: "vercel", accountId: "acc_1" });
    expect(registerAccount(a, { provider: "vercel", accountId: "acc_1" })).toEqual({ vercel: "acc_1" });
  });

  it("refuses a second account on the same provider", () => {
    const a = registerAccount({}, { provider: "vercel", accountId: "acc_1" });
    expect(() => registerAccount(a, { provider: "vercel", accountId: "acc_2" })).toThrow(ComplianceError);
  });

  it("allows different providers", () => {
    const a = registerAccount({}, { provider: "vercel", accountId: "acc_1" });
    expect(registerAccount(a, { provider: "neon", accountId: "acc_9" })).toEqual({ vercel: "acc_1", neon: "acc_9" });
  });
});

describe("tosReviewIssues", () => {
  it("flags stale reviews and unverified limits", () => {
    const issues = tosReviewIssues(pg, new Date("2027-06-01T00:00:00Z"));
    expect(issues.some((i) => i.includes("days ago"))).toBe(true);
    expect(issues.some((i) => i.includes("unverified"))).toBe(true);
  });
});
