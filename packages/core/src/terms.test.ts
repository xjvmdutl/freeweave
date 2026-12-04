import { describe, expect, it } from "vitest";
import { changeIssue, comparePage, limitLines, pageText, runTermsWatch, snapshotPage, watchedPages } from "./terms.js";
import type { AdapterMeta } from "./types.js";

const LIMITS = `<html><head><title>Limits</title><script>var t = 100000;</script></head><body>
<h1>Workers limits</h1>
<table><tr><td>Requests</td><td>100,000 requests/day</td></tr>
<tr><td>CPU time</td><td>10 ms</td></tr></table>
<p>Storage up to 5 GB &amp; 500&nbsp;MB per database.</p>
<p>Read the docs for details.</p>
<footer>© 2026 Cloudflare, Inc.</footer></body></html>`;

describe("pageText / limitLines", () => {
  it("keeps visible text, one block per line, without scripts or entities", () => {
    expect(pageText(LIMITS)).toBe(
      "Workers limits\nRequests\n100,000 requests/day\nCPU time\n10 ms\nStorage up to 5 GB & 500 MB per database.\nRead the docs for details.\n© 2026 Cloudflare, Inc.",
    );
  });

  it("picks the lines with numbers and units, skipping copyright lines", () => {
    expect(limitLines(pageText(LIMITS))).toEqual(["100,000 requests/day", "10 ms", "Storage up to 5 GB & 500 MB per database."]);
  });
});

describe("snapshots", () => {
  const at = new Date("2026-12-04T00:00:00Z");

  it("reports changed limit lines, ignoring unrelated edits", () => {
    const before = snapshotPage("u", "limits", LIMITS, at);
    expect(comparePage("cloudflare", before, snapshotPage("u", "limits", LIMITS.replace("Read the docs", "See the docs"), at))).toBeNull();
    const change = comparePage("cloudflare", before, snapshotPage("u", "limits", LIMITS.replace("100,000 requests/day", "50,000 requests/day"), at));
    expect(change).toEqual({ provider: "cloudflare", url: "u", kind: "limits", added: ["50,000 requests/day"], removed: ["100,000 requests/day"] });
  });

  it("treats a first look as a baseline, and compares terms as whole text", () => {
    expect(comparePage("x", undefined, snapshotPage("u", "terms", "<p>Hi</p>", at))).toBeNull();
    const change = comparePage("x", snapshotPage("u", "terms", "<p>You may not avoid limits.</p>", at), snapshotPage("u", "terms", "<p>You may not avoid fees or limits.</p>", at));
    expect(change).toMatchObject({ kind: "terms", chars: [25, 33] });
  });
});

const meta = {
  id: "cloudflare",
  displayName: "Cloudflare",
  sources: { limits: ["https://l"], terms: ["https://t"] },
} as AdapterMeta;

describe("watchedPages / changeIssue", () => {
  it("lists every source page", () => {
    expect(watchedPages([meta, { ...meta, id: "none", sources: undefined }])).toEqual([
      { provider: "cloudflare", url: "https://l", kind: "limits" },
      { provider: "cloudflare", url: "https://t", kind: "terms" },
    ]);
  });

  it("writes a reviewable issue with a stable marker", () => {
    const changes = [
      { provider: "cloudflare", url: "https://l", kind: "limits" as const, added: ["50,000 requests/day"], removed: ["100,000 requests/day"] },
      { provider: "cloudflare", url: "https://t", kind: "terms" as const, added: [], removed: [], chars: [12000, 12450] as [number, number] },
    ];
    const issue = changeIssue(meta, changes);
    expect(issue.title).toBe("Free-tier change: Cloudflare");
    expect(issue.body).toContain("```diff\n- 100,000 requests/day\n+ 50,000 requests/day\n```");
    expect(issue.body).toContain("The text changed (12,000 → 12,450 characters)");
    expect(issue.body).toContain("packages/adapters/cloudflare/src/meta.ts");
    expect(issue.body.endsWith(issue.marker)).toBe(true);
    expect(changeIssue(meta, changes).marker).toBe(issue.marker);
  });
});

describe("runTermsWatch", () => {
  const html = (n: string) => `<p>${n} requests/day</p>`;
  const metas = [
    { id: "a", displayName: "A", sources: { limits: ["https://a/limits"], terms: ["https://a/terms"] } },
    { id: "b", displayName: "B", sources: { limits: ["https://b/limits"], terms: [] } },
  ] as unknown as AdapterMeta[];
  const at = new Date("2026-12-01T00:00:00Z");

  it("baselines, then reports changes per provider and keeps unreadable pages", async () => {
    const first = await runTermsWatch({
      metas,
      previous: {},
      fetchPage: async (url) => (url === "https://a/terms" ? "<p>Terms</p>" : html("100")),
      report: async () => {
        throw new Error("nothing to report on a baseline");
      },
      now: at,
    });
    expect(first.pages.map((p) => p.status)).toEqual(["baseline", "baseline", "baseline"]);

    const reports: string[] = [];
    const second = await runTermsWatch({
      metas,
      previous: first.next,
      fetchPage: async (url) => {
        if (url === "https://b/limits") throw new Error("HTTP 503");
        return url === "https://a/terms" ? "<p>Terms</p>" : html("50");
      },
      report: async (m, c) => void reports.push(`${m.id}:${c.map((x) => x.added.join()).join()}`),
      now: new Date("2027-01-01T00:00:00Z"),
    });
    expect(second.pages.map((p) => p.status)).toEqual(["changed", "unchanged", "unreadable"]);
    expect(reports).toEqual(["a:50 requests/day"]);
    expect(second.next["https://a/limits"]!.lines).toEqual(["50 requests/day"]);
    expect(second.next["https://b/limits"]).toEqual(first.next["https://b/limits"]);
  });

  it("keeps the old snapshot when a report fails, so the next run reports again", async () => {
    const previous = { "https://b/limits": snapshotPage("https://b/limits", "limits", html("100"), at) };
    const result = await runTermsWatch({
      metas: [metas[1]!],
      previous,
      fetchPage: async () => html("50"),
      report: async () => {
        throw new Error("GitHub 403");
      },
      now: at,
    });
    expect(result.failedReports).toEqual([{ provider: "b", error: "GitHub 403" }]);
    expect(result.next["https://b/limits"]).toEqual(previous["https://b/limits"]);
  });
});

describe("pageText on hostile input", () => {
  it("stays fast with many unclosed comments and tags", () => {
    const evil = "<!--".repeat(50_000) + "<script".repeat(50_000) + "<p>1 GB</p>";
    const t = Date.now();
    pageText(evil);
    pageText("<p>" + "<script>".repeat(50_000));
    pageText("<".repeat(100_000) + "<br" + " ".repeat(100_000));
    expect(Date.now() - t).toBeLessThan(1000);
  });

  it("does not mistake <header> for <head>", () => {
    expect(pageText("<header>5 GB storage</header><head><title>x</title></head>")).toBe("5 GB storage");
  });
});
