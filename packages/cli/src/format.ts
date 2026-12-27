import type { FreeTierReport, PlanResult } from "@freeweave/core";

/** Render rows as an aligned plain-text table. */
export function table(head: string[], rows: string[][]): string {
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd();
  return [line(head), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)].join("\n");
}

const pct = (n: number) => n.toFixed(2);

export function renderPlan(result: PlanResult, verbose: boolean, freeTier?: FreeTierReport): string {
  const out: string[] = [];
  if (result.placements.length > 0) {
    out.push(
      table(
        ["component", "layer", "provider", "score", "headroom", "latency", "coloc", "reliab", "auto-move"],
        result.placements.map((p) => [
          p.component,
          p.layer,
          p.provider,
          pct(p.score),
          p.usageUnknown ? "?" : pct(p.breakdown.headroom),
          pct(p.breakdown.latency),
          pct(p.breakdown.colocation),
          pct(p.breakdown.reliability),
          p.autoRelocatable ? "yes" : "no",
        ]),
      ),
    );
  }

  for (const p of result.placements) {
    for (const w of p.warnings) out.push(`! ${p.component}: ${w}`);
    if (verbose) {
      for (const a of p.alternatives) out.push(`  ${p.component}: alternative ${a.provider} (${pct(a.score)}${a.usageUnknown ? ", usage unknown" : ""})`);
      for (const r of p.rejected) out.push(`  ${p.component}: ${r.provider} rejected — ${r.reason}`);
    }
  }

  if (freeTier && freeTier.warnings.length > 0) out.push(`\n${renderFreeTier(freeTier)}`);

  for (const u of result.unplaced) {
    out.push(`\nx ${u.component} (${u.layer}) could not be placed:`);
    for (const r of u.rejected) out.push(`    ${r.provider}: ${r.reason}`);
  }
  return out.join("\n");
}

/** `plan`'s free-tier side effects, grouped by component, with the assumptions behind the numbers. */
export function renderFreeTier(report: FreeTierReport): string {
  const out = ["Free-tier side effects"];
  let current = "";
  for (const w of report.warnings) {
    const head = `${w.component} on ${w.provider}`;
    if (head !== current) out.push(`  ${head}`);
    current = head;
    out.push(`    ~ ${w.message}`);
  }
  if (report.assumptions.length) out.push(`  Assumed: ${report.assumptions.join("; ")}.`);
  return out.join("\n");
}
