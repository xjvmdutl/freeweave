#!/usr/bin/env node
// Monthly check of the pages each adapter's limits and terms come from.
// Usage: node scripts/terms-watch.mjs --snapshot prev.json --out next.json [--dry-run]
// With GITHUB_TOKEN and GITHUB_REPOSITORY set (GitHub Actions), changes open or update an issue.
// Run `pnpm build` first: this imports the built packages.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { changeIssue, runTermsWatch } from "../packages/core/dist/index.js";
import { meta as atlas } from "../packages/adapters/atlas/dist/index.js";
import { meta as b2 } from "../packages/adapters/b2/dist/index.js";
import { meta as brevo } from "../packages/adapters/brevo/dist/index.js";
import { meta as cloudflare } from "../packages/adapters/cloudflare/dist/index.js";
import { meta as grafana } from "../packages/adapters/grafana/dist/index.js";
import { meta as neon } from "../packages/adapters/neon/dist/index.js";
import { meta as resend } from "../packages/adapters/resend/dist/index.js";
import { meta as supabase } from "../packages/adapters/supabase/dist/index.js";
import { meta as render } from "../packages/adapters/render/dist/index.js";
import { meta as tidb } from "../packages/adapters/tidb/dist/index.js";
import { meta as turso } from "../packages/adapters/turso/dist/index.js";
import { meta as upstash } from "../packages/adapters/upstash/dist/index.js";
import { meta as vercel } from "../packages/adapters/vercel/dist/index.js";

const { values } = parseArgs({
  options: {
    snapshot: { type: "string", default: "terms-snapshot.json" },
    out: { type: "string", default: "terms-snapshot.json" },
    "dry-run": { type: "boolean" },
  },
});

const LABEL = "terms-change";
const token = process.env.GITHUB_TOKEN;
const repo = process.env.GITHUB_REPOSITORY;

async function fetchPage(url) {
  const res = await fetch(url, {
    headers: { "User-Agent": "freeweave-terms-watch (+https://github.com/xjvmdutl/freeweave)", Accept: "text/html" },
    redirect: "follow",
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function gh(method, path, body) {
  const res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`GitHub ${method} ${path}: ${res.status} ${await res.text()}`);
  return res.status === 204 ? undefined : res.json();
}

async function report(meta, changes) {
  const issue = changeIssue(meta, changes);
  if (values["dry-run"] || !token || !repo) {
    console.log(`\n--- ${issue.title} (not posted) ---\n${issue.body}\n`);
    return;
  }
  await gh("POST", "/labels", { name: LABEL, color: "d93f0b", description: "A provider's limits or terms page changed" }).catch(() => {});
  const open = await gh("GET", `/issues?state=open&labels=${LABEL}&per_page=100`);
  if (open.some((i) => i.body?.includes(issue.marker))) return; // already reported
  const same = open.find((i) => i.title === issue.title);
  if (same) await gh("POST", `/issues/${same.number}/comments`, { body: issue.body });
  else await gh("POST", "/issues", { title: issue.title, body: issue.body, labels: [LABEL, "adapter"] });
}

const previous = existsSync(values.snapshot) ? JSON.parse(readFileSync(values.snapshot, "utf8")) : {};
const result = await runTermsWatch({ metas: [cloudflare, supabase, neon, atlas, render, turso, upstash, grafana, b2, tidb, vercel, resend, brevo], previous, fetchPage, report });
writeFileSync(values.out, JSON.stringify(result.next, null, 2) + "\n");

const rows = result.pages.map((p) => `| ${p.provider} | ${p.kind} | ${p.url} | ${p.status}${p.detail ? ` (${p.detail})` : ""} |`);
const summary = ["## Terms watch", "", "| Provider | Page | URL | Result |", "| --- | --- | --- | --- |", ...rows, ""];
if (result.reported.length) summary.push(`Reported: ${result.reported.join(", ")}`);
for (const f of result.failedReports) summary.push(`Report failed for ${f.provider}: ${f.error}`);
console.log(summary.join("\n"));
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary.join("\n") + "\n");

const unreadable = result.pages.filter((p) => p.status === "unreadable").length;
if (unreadable === result.pages.length || result.failedReports.length) process.exit(1);
