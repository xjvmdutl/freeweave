import { describe, expect, it } from "vitest";
import { renderFreeTier, renderPlan } from "./format.js";

describe("renderFreeTier", () => {
  const report = {
    warnings: [
      { component: "api", provider: "cloudrun", kind: "cold-start" as const, message: "scales to zero." },
      { component: "api", provider: "cloudrun", kind: "cpu-throttled" as const, message: "CPU is only allocated while a request is served." },
      { component: "db", provider: "neon", kind: "cold-start" as const, message: "scales to zero." },
    ],
    assumptions: ["a scheduled call runs 1 s", "the app starts in 10 s"],
  };

  it("groups the side effects by component and ends with the assumptions", () => {
    expect(renderFreeTier(report)).toBe(
      [
        "Free-tier side effects",
        "  api on cloudrun",
        "    ~ scales to zero.",
        "    ~ CPU is only allocated while a request is served.",
        "  db on neon",
        "    ~ scales to zero.",
        "  Assumed: a scheduled call runs 1 s; the app starts in 10 s.",
      ].join("\n"),
    );
  });

  it("is part of the plan only when there is something to say", () => {
    const result = { placements: [], unplaced: [] };
    expect(renderPlan(result, false, report)).toContain("Free-tier side effects");
    expect(renderPlan(result, false, { warnings: [], assumptions: [] })).toBe("");
  });
});
