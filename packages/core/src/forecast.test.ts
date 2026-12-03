import { describe, expect, it } from "vitest";
import { forecastExhaustion } from "./forecast.js";

describe("forecastExhaustion", () => {
  const samples = [
    { at: "2026-12-01T00:00:00Z", used: 10 },
    { at: "2026-12-02T00:00:00Z", used: 20 },
    { at: "2026-12-03T00:00:00Z", used: 30 },
  ];

  it("predicts the day a linear trend hits the limit", () => {
    const f = forecastExhaustion(samples, 100, "2027-01-01T00:00:00Z");
    expect(f.perDay).toBeCloseTo(10);
    expect(f.exhaustsAt).toBe("2026-12-10T00:00:00.000Z");
    expect(f.exhaustsBeforeReset).toBe(true);
  });

  it("is calm when the reset comes first", () => {
    const f = forecastExhaustion(samples, 100, "2026-12-05T00:00:00Z");
    expect(f.exhaustsBeforeReset).toBe(false);
  });

  it("needs two samples for a trend", () => {
    expect(forecastExhaustion(samples.slice(0, 1), 100).exhaustsAt).toBeNull();
  });
});
