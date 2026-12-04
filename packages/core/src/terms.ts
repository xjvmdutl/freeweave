import { createHash } from "node:crypto";
import type { AdapterMeta } from "./types.js";

/**
 * Change detection for the pages an adapter's limits and terms were read from.
 * Limits pages are reduced to the lines that carry numbers with units (what the
 * quotas in meta.ts are made of); terms pages are compared as whole text.
 */

export type PageKind = "limits" | "terms";

export interface PageSnapshot {
  url: string;
  kind: PageKind;
  /** sha256 of the signal: the limit lines, or the whole text for terms. */
  hash: string;
  /** Limits pages: the lines that carry numbers, in page order. */
  lines?: string[];
  /** Terms pages: characters of visible text. */
  chars?: number;
  checkedAt: string;
}

/** url → snapshot. */
export type TermsSnapshot = Record<string, PageSnapshot>;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", mdash: "—", ndash: "–", hellip: "…" };

const HIDDEN = ["script", "style", "noscript", "svg", "template", "head"];

/**
 * Remove comments and hidden elements with a linear scan (pages come from the
 * network: no backtracking regex over unbounded input).
 */
function stripHidden(html: string): string {
  const lower = html.toLowerCase();
  let out = "";
  let i = 0;
  while (i < html.length) {
    const lt = lower.indexOf("<", i);
    if (lt < 0) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);
    if (lower.startsWith("<!--", lt)) {
      const end = lower.indexOf("-->", lt + 4);
      out += " ";
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    const tag = HIDDEN.find((t) => lower.startsWith(`<${t}`, lt) && !/[a-z0-9-]/.test(lower[lt + t.length + 1] ?? ""));
    if (tag) {
      const end = lower.indexOf(`</${tag}`, lt + tag.length + 1);
      const close = end < 0 ? -1 : lower.indexOf(">", end);
      out += " ";
      i = close < 0 ? html.length : close + 1;
      continue;
    }
    out += "<";
    i = lt + 1;
  }
  return out;
}

/** Visible text of an HTML page, one block per line. */
export function pageText(html: string): string {
  return stripHidden(html)
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/section|\/article|\/td|\/th|\/dt|\/dd|\/table|\/ul|\/ol|hr)\b[^<>]*>/gi, "\n")
    .replace(/<[^<>]+>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, e: string) => {
      if (e.startsWith("#x")) return String.fromCodePoint(parseInt(e.slice(2), 16));
      if (e.startsWith("#") && e !== "#39") return String.fromCodePoint(Number(e.slice(1)));
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

const UNIT =
  /(?:\$\s?\d|\d[\d,.]*\s*(?:[KMGT]i?B|ms|seconds?|minutes?|hours?|h|days?|weeks?|months?|requests?|projects?|branches?|databases?|invocations?|rows?|operations?|ops|connections?|%|CU-hours?|compute hours?|million|billion|[KMB])\b)/i;

/** The lines of a limits page that state numbers with units, deduplicated, in page order. */
export function limitLines(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of text.split("\n")) {
    if (line.length > 240 || !UNIT.test(line)) continue;
    // Copyright notices and dates move on their own.
    if (/©|copyright|last updated|updated on/i.test(line)) continue;
    if (!seen.has(line)) {
      seen.add(line);
      out.push(line);
    }
  }
  return out;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export function snapshotPage(url: string, kind: PageKind, html: string, at: Date): PageSnapshot {
  const text = pageText(html);
  if (kind === "limits") {
    const lines = limitLines(text);
    return { url, kind, hash: sha256(lines.join("\n")), lines, checkedAt: at.toISOString() };
  }
  return { url, kind, hash: sha256(text), chars: text.length, checkedAt: at.toISOString() };
}

export interface PageChange {
  provider: string;
  url: string;
  kind: PageKind;
  /** Limits pages: lines that appeared / disappeared. */
  added: string[];
  removed: string[];
  /** Terms pages: text size before → after. */
  chars?: [number, number];
}

/** Compare two snapshots of the same page. null = unchanged, or no earlier snapshot (a baseline). */
export function comparePage(provider: string, prev: PageSnapshot | undefined, next: PageSnapshot): PageChange | null {
  if (!prev || prev.hash === next.hash) return null;
  if (next.kind === "limits") {
    const before = new Set(prev.lines ?? []);
    const after = new Set(next.lines ?? []);
    return {
      provider,
      url: next.url,
      kind: next.kind,
      added: [...after].filter((l) => !before.has(l)),
      removed: [...before].filter((l) => !after.has(l)),
    };
  }
  return { provider, url: next.url, kind: next.kind, added: [], removed: [], chars: [prev.chars ?? 0, next.chars ?? 0] };
}

/** Every page to watch, from the adapters' metadata. */
export function watchedPages(metas: readonly AdapterMeta[]): { provider: string; url: string; kind: PageKind }[] {
  const pages: { provider: string; url: string; kind: PageKind }[] = [];
  for (const m of metas) {
    for (const url of m.sources?.limits ?? []) pages.push({ provider: m.id, url, kind: "limits" });
    for (const url of m.sources?.terms ?? []) pages.push({ provider: m.id, url, kind: "terms" });
  }
  return pages;
}

const MAX_LINES = 30;

/** Issue title and body for one provider's changed pages. The marker lets a re-run skip what it already reported. */
export function changeIssue(meta: AdapterMeta, changes: readonly PageChange[]): { title: string; body: string; marker: string } {
  const marker = `<!-- freeweave-terms:${sha256(JSON.stringify(changes)).slice(0, 16)} -->`;
  const parts: string[] = [
    `The pages FreeWeave's **${meta.displayName}** adapter was built from have changed since the last monthly check.`,
    "",
  ];
  for (const c of changes) {
    parts.push(`### ${c.kind === "limits" ? "Limits" : "Terms"}: ${c.url}`, "");
    if (c.kind === "terms") {
      parts.push(`The text changed (${c.chars![0].toLocaleString("en-US")} → ${c.chars![1].toLocaleString("en-US")} characters). Read it for clauses on commercial use, multiple accounts or avoiding limits.`, "");
      continue;
    }
    if (!c.added.length && !c.removed.length) {
      parts.push("Only the order of the lines with numbers changed.", "");
      continue;
    }
    parts.push("```diff");
    for (const l of c.removed.slice(0, MAX_LINES)) parts.push(`- ${l}`);
    for (const l of c.added.slice(0, MAX_LINES)) parts.push(`+ ${l}`);
    const more = Math.max(0, c.removed.length - MAX_LINES) + Math.max(0, c.added.length - MAX_LINES);
    if (more) parts.push(`… ${more} more`);
    parts.push("```", "");
  }
  parts.push(
    "**To do**",
    "",
    `- [ ] Compare with \`packages/adapters/${meta.id}/src/meta.ts\` (quotas, \`commercialAllowed\`, \`intentClause\`)`,
    "- [ ] Update the numbers or flags if they changed, and set `tos.reviewedAt` to today",
    "- [ ] Close this issue (unrelated page edits can be closed as is)",
    "",
    "_Opened by the monthly terms-watch workflow._",
    marker,
  );
  return { title: `Free-tier change: ${meta.displayName}`, body: parts.join("\n"), marker };
}

export interface TermsWatchDeps {
  metas: readonly AdapterMeta[];
  previous: TermsSnapshot;
  /** HTML of a page; throws when it can't be read. */
  fetchPage(url: string): Promise<string>;
  /** Report one provider's changes (open or update an issue). Throws on failure. */
  report(meta: AdapterMeta, changes: PageChange[]): Promise<void>;
  now?: Date;
}

export interface TermsWatchResult {
  /** The snapshot to save: unchanged pages keep their old entry when they could not be read or reported. */
  next: TermsSnapshot;
  pages: { provider: string; url: string; kind: PageKind; status: "unchanged" | "changed" | "baseline" | "unreadable"; detail?: string }[];
  reported: string[];
  failedReports: { provider: string; error: string }[];
}

/**
 * One monthly pass: read every source page, compare with the last snapshot, report
 * changes per provider. A provider whose report fails keeps its old snapshot, so the
 * next run reports it again.
 */
export async function runTermsWatch(deps: TermsWatchDeps): Promise<TermsWatchResult> {
  const now = deps.now ?? new Date();
  const next: TermsSnapshot = { ...deps.previous };
  const pages: TermsWatchResult["pages"] = [];
  const changes = new Map<string, PageChange[]>();

  for (const page of watchedPages(deps.metas)) {
    let html: string;
    try {
      html = await deps.fetchPage(page.url);
    } catch (e) {
      pages.push({ ...page, status: "unreadable", detail: e instanceof Error ? e.message : String(e) });
      continue;
    }
    const snap = snapshotPage(page.url, page.kind, html, now);
    const prev = deps.previous[page.url];
    const change = comparePage(page.provider, prev, snap);
    next[page.url] = snap;
    if (change) {
      changes.set(page.provider, [...(changes.get(page.provider) ?? []), change]);
      pages.push({ ...page, status: "changed" });
    } else {
      pages.push({ ...page, status: prev ? "unchanged" : "baseline" });
    }
  }

  const reported: string[] = [];
  const failedReports: TermsWatchResult["failedReports"] = [];
  for (const [provider, list] of changes) {
    const meta = deps.metas.find((m) => m.id === provider)!;
    try {
      await deps.report(meta, list);
      reported.push(provider);
    } catch (e) {
      failedReports.push({ provider, error: e instanceof Error ? e.message : String(e) });
      for (const c of list) {
        const prev = deps.previous[c.url];
        if (prev) next[c.url] = prev;
      }
    }
  }
  return { next, pages, reported, failedReports };
}
