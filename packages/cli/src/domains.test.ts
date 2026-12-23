import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createStubAdapter,
  type AdapterMeta,
  type DnsRecord,
  type DnsZoneManager,
  type Layer,
  type ManagedDnsRecord,
  type ProviderAdapter,
} from "@freeweave/core";
import { beforeEach, describe, expect, it } from "vitest";
import { connectDomains, isAllowedDnsName } from "./domains.js";
import { relocateCommand } from "./relocate.js";
import { MemoryStore } from "./secrets.js";
import { loadState, saveState } from "./state.js";

const meta = (id: string, layers: Layer[], customDomains?: Layer[]): AdapterMeta => ({
  id,
  displayName: id[0]!.toUpperCase() + id.slice(1),
  network: id,
  layers,
  runtimes: ["node-edge"],
  regions: ["global-edge"],
  ...(customDomains ? { customDomains } : {}),
  quotas: [],
  limitsVerified: true,
  tos: { url: "https://example.com", commercialAllowed: true, intentClause: false, reviewedAt: "2026-12-23" },
  usageApi: "official",
});

/** In-memory Cloudflare-like DNS manager for deterministic tests. */
function makeDnsManager(zoneName: string, initial: ManagedDnsRecord[] = [], opts: { denyWrite?: boolean } = {}) {
  const records: ManagedDnsRecord[] = initial.map((r) => ({ ...r }));
  let seq = 100;
  const dns: DnsZoneManager = {
    async findZone(hostname) {
      const h = hostname.toLowerCase();
      if (h === zoneName || h.endsWith(`.${zoneName}`)) return { id: "zone-1", name: zoneName, active: true };
      return null;
    },
    async listRecords(_zoneId, name) {
      return records.filter((r) => r.name.toLowerCase() === name.toLowerCase()).map((r) => ({ ...r }));
    },
    async upsertRecord(_zoneId, record, { proxied }) {
      if (opts.denyWrite) {
        const err = new Error("Cloudflare API error (403): forbidden");
        (err as { status?: number }).status = 403;
        throw err;
      }
      const routing = record.type === "A" || record.type === "AAAA" || record.type === "CNAME";
      if (!routing) {
        const hit = records.find((r) => r.type === record.type && r.name === record.name && r.value === record.value);
        if (hit) return { action: "unchanged", record, recordId: hit.id };
        const created: ManagedDnsRecord = { ...record, id: `r-${++seq}` };
        records.push(created);
        return { action: "create", record, recordId: created.id };
      }
      const conflicts = records.filter(
        (r) => r.name === record.name && (r.type === "A" || r.type === "AAAA" || r.type === "CNAME"),
      );
      if (conflicts.length === 1 && conflicts[0]!.type === record.type && conflicts[0]!.value === record.value && (conflicts[0]!.proxied ?? false) === Boolean(proxied)) {
        return { action: "unchanged", record, recordId: conflicts[0]!.id };
      }
      const previous = conflicts.map((c) => ({ ...c }));
      for (const c of conflicts) {
        const idx = records.findIndex((x) => x.id === c.id);
        if (idx >= 0) records.splice(idx, 1);
      }
      const created: ManagedDnsRecord = { ...record, id: `r-${++seq}`, proxied: Boolean(proxied) };
      records.push(created);
      return { action: previous.length ? "update" : "create", record, ...(previous.length ? { previous } : {}), recordId: created.id };
    },
    async deleteRecord(_zoneId, recordId) {
      const idx = records.findIndex((r) => r.id === recordId);
      if (idx >= 0) records.splice(idx, 1);
    },
  };
  return { dns, records };
}

describe("isAllowedDnsName", () => {
  it("allows declared hostname, its subdomains, and underscore verification names on the parent domain", () => {
    expect(isAllowedDnsName("app.example.com", "app.example.com")).toBe(true);
    expect(isAllowedDnsName("app.example.com.", "app.example.com")).toBe(true);
    expect(isAllowedDnsName("send.mail.example.com", "mail.example.com")).toBe(true);
    expect(isAllowedDnsName("resend._domainkey.mail.example.com", "mail.example.com")).toBe(true);
    expect(isAllowedDnsName("_vercel.example.com", "app.example.com")).toBe(true);
    expect(isAllowedDnsName("_acme-challenge.app.example.com", "app.example.com")).toBe(true);
  });

  it("refuses unrelated sibling hostnames and other domains", () => {
    expect(isAllowedDnsName("other.example.com", "app.example.com")).toBe(false);
    expect(isAllowedDnsName("example.com", "app.example.com")).toBe(false);
    expect(isAllowedDnsName("app.evil.com", "app.example.com")).toBe(false);
    expect(isAllowedDnsName("_vercel.evil.com", "app.example.com")).toBe(false);
  });
});

describe("automatic Cloudflare DNS in connectDomains", () => {
  it("upserts DNS-only records automatically, refuses out-of-scope names, and respects --no-dns / 403 fallback", async () => {
    const { dns, records } = makeDnsManager("example.com");
    const cfAdapter: ProviderAdapter = { ...createStubAdapter(meta("cloudflare", ["frontend"])), dns };
    let calls = 0;
    const vercelAdapter: ProviderAdapter = {
      ...createStubAdapter(meta("vercel", ["frontend"], ["frontend"])),
      domain: async (_r, hostname) => {
        calls++;
        const pendingRecords: DnsRecord[] = [
          { type: "CNAME", name: hostname, value: "cname.vercel-dns.com" },
          { type: "TXT", name: "_vercel.example.com", value: "vc-verify=123" },
          { type: "CNAME", name: "unrelated.example.com", value: "evil.example" },
        ];
        return calls === 1
          ? { hostname, status: "pending", records: pendingRecords, detail: "waiting for DNS" }
          : { hostname, status: "active", records: [] };
      },
    };
    const stack = {
      project: "shop",
      usage: "personal" as const,
      components: { web: { layer: "frontend" as const, dist: "./dist", spa: false, proxy: {}, domain: "app.example.com", env: {} } },
      mesh: { mode: "report" as const },
      policy: { warnAt: 0.8, autoRelocate: "none" as const, weights: { headroom: 0.4, latency: 0.25, colocation: 0.25, reliability: 0.1 } },
    };
    const resources = { web: { provider: "vercel", layer: "frontend" as const, resourceId: "p1", outputs: { url: "https://shop.vercel.app" }, at: "t" } };
    const out: string[] = [];

    const ok = await connectDomains(stack, resources, ["web"], {
      adapters: [cfAdapter, vercelAdapter],
      credentialFor: (p) => ({ provider: p, token: "tok", accountId: "acc-1" }),
      log: (s) => out.push(s),
      error: (s) => out.push(s),
      sleep: async () => {},
      waitMs: 15_000,
    });
    expect(ok).toBe(true);
    // Allowed records were created as DNS-only; unrelated.example.com was refused and left for manual display.
    expect(records.map((r) => [r.type, r.name, r.value, r.proxied])).toEqual([
      ["CNAME", "app.example.com", "cname.vercel-dns.com", false],
      ["TXT", "_vercel.example.com", "vc-verify=123", undefined],
    ]);
    expect(out.join("\n")).toContain("[Cloudflare DNS] create CNAME app.example.com → cname.vercel-dns.com (DNS-only)");
    expect(out.join("\n")).toContain("unrelated.example.com");

    // With --no-dns (autoDns: false), nothing is written to DNS.
    const { dns: dns2, records: rec2 } = makeDnsManager("example.com");
    calls = 0;
    const out2: string[] = [];
    await connectDomains(stack, resources, ["web"], {
      adapters: [{ ...createStubAdapter(meta("cloudflare", ["frontend"])), dns: dns2 }, vercelAdapter],
      credentialFor: (p) => ({ provider: p, token: "tok", accountId: "acc-1" }),
      log: (s) => out2.push(s),
      error: (s) => out2.push(s),
      sleep: async () => {},
      waitMs: 0,
      autoDns: false,
    });
    expect(rec2).toEqual([]);
    expect(out2.join("\n")).toContain("Add these records at your DNS host");

    // With missing Zone:DNS:Edit (403), gracefully falls back to manual instructions.
    const { dns: dns3 } = makeDnsManager("example.com", [], { denyWrite: true });
    calls = 0;
    const out3: string[] = [];
    await connectDomains(stack, resources, ["web"], {
      adapters: [{ ...createStubAdapter(meta("cloudflare", ["frontend"])), dns: dns3 }, vercelAdapter],
      credentialFor: (p) => ({ provider: p, token: "tok", accountId: "acc-1" }),
      log: (s) => out3.push(s),
      error: (s) => out3.push(s),
      sleep: async () => {},
      waitMs: 0,
    });
    expect(out3.join("\n")).toContain("lacks Zone:DNS:Edit");
    expect(out3.join("\n")).toContain("Add these records at your DNS host");
  });
});

describe("zero-downtime custom-domain cutover in relocate", () => {
  let cwd: string;
  let store: MemoryStore;
  const env = { FREEWEAVE_NETLIFY_TOKEN: "t-net", FREEWEAVE_VERCEL_TOKEN: "t-ver", FREEWEAVE_CLOUDFLARE_TOKEN: "t-cf" };

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "fw-dns-reloc-"));
    store = new MemoryStore();
    mkdirSync(join(cwd, "dist"), { recursive: true });
    writeFileSync(join(cwd, "dist/index.html"), "<h1>hi</h1>");
    writeFileSync(
      join(cwd, "stack.yaml"),
      `project: shop
usage: personal
components:
  web:
    layer: frontend
    dist: ./dist
    domain: app.example.com
`,
    );
    saveState(cwd, {
      tosAcceptedAt: "2026-12-23T00:00:00Z",
      project: "shop",
      accounts: { netlify: "a-net", vercel: "a-ver", cloudflare: "a-cf" },
      resources: {
        web: { provider: "netlify", layer: "frontend", resourceId: "site-old", outputs: { url: "https://shop.netlify.app", domainUrl: "https://app.example.com" }, at: "2026-12-23T00:00:00Z" },
      },
      history: [],
      relocations: {},
    });
  });

  function setupAdapters(initialRecords: ManagedDnsRecord[]) {
    const { dns, records } = makeDnsManager("example.com", initialRecords);
    const cf: ProviderAdapter = { ...createStubAdapter(meta("cloudflare", ["backend"])), dns };
    const netlify: ProviderAdapter = {
      ...createStubAdapter(meta("netlify", ["frontend"], ["frontend"])),
      implemented: { verify: true, quota: false, deploy: ["frontend"] },
      destroy: async () => {},
    };
    const vercel: ProviderAdapter = {
      ...createStubAdapter(meta("vercel", ["frontend"], ["frontend"])),
      implemented: { verify: true, quota: false, deploy: ["frontend"] },
      deploy: async () => ({ resourceId: "prj-new", outputs: { url: "https://shop.vercel.app" }, secrets: {} }),
      destroy: async () => {},
      domain: async (_res, hostname) => ({
        hostname,
        status: "pending",
        records: [
          { type: "TXT", name: "_vercel.example.com", value: "vc-domain-verify=new" },
          { type: "CNAME", name: hostname, value: "cname.vercel-dns.com" },
        ],
        detail: "waiting for verification",
      }),
    };
    return { adapters: [cf, netlify, vercel], records };
  }

  it("previews planned DNS changes, stages TXT, cuts over CNAME, and restores previous DNS on --rollback", async () => {
    const { adapters, records } = setupAdapters([
      { id: "r-live", type: "CNAME", name: "app.example.com", value: "shop.netlify.app", proxied: true },
    ]);
    const dryLogs: string[] = [];
    expect(
      await relocateCommand(["web", "--to", "vercel"], {
        adapters,
        store,
        cwd,
        env,
        log: (s) => dryLogs.push(s),
        error: (s) => dryLogs.push(s),
      }),
    ).toBe(0);
    expect(dryLogs.join("\n")).toContain("Planned DNS changes (Cloudflare zone: example.com)");
    expect(dryLogs.join("\n")).toContain("current  CNAME app.example.com → shop.netlify.app (proxied)");
    expect(records).toHaveLength(1); // dry run changes nothing

    // Apply: stages TXT, verifies target, cuts over CNAME, records previousRouting in state.json.
    const applyLogs: string[] = [];
    expect(
      await relocateCommand(["web", "--to", "vercel", "--apply", "--yes"], {
        adapters,
        store,
        cwd,
        env,
        check: async () => 200,
        log: (s) => applyLogs.push(s),
        error: (s) => applyLogs.push(s),
      }),
    ).toBe(0);
    expect(records.some((r) => r.type === "TXT" && r.name === "_vercel.example.com")).toBe(true);
    expect(records.find((r) => r.type === "CNAME" && r.name === "app.example.com")).toMatchObject({
      value: "cname.vercel-dns.com",
      proxied: false,
    });
    const runState = loadState(cwd).relocations.web!;
    expect(runState.dns?.previousRouting[0]).toMatchObject({ type: "CNAME", value: "shop.netlify.app", proxied: true });

    // Rollback: restores original proxied CNAME to shop.netlify.app and removes verification TXT.
    expect(
      await relocateCommand(["web", "--rollback", "--yes"], {
        adapters,
        store,
        cwd,
        env,
        log: () => {},
        error: () => {},
      }),
    ).toBe(0);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ type: "CNAME", name: "app.example.com", value: "shop.netlify.app", proxied: true });
  });

  it("removes stale verification TXT records on --finish while keeping the new live CNAME", async () => {
    const { adapters, records } = setupAdapters([
      { id: "r-live", type: "CNAME", name: "app.example.com", value: "shop.netlify.app", proxied: false },
    ]);
    expect(
      await relocateCommand(["web", "--to", "vercel", "--apply", "--yes"], {
        adapters,
        store,
        cwd,
        env,
        check: async () => 200,
        log: () => {},
        error: () => {},
      }),
    ).toBe(0);
    expect(records.some((r) => r.type === "TXT" && r.name === "_vercel.example.com")).toBe(true);

    expect(
      await relocateCommand(["web", "--finish", "--yes"], {
        adapters,
        store,
        cwd,
        env,
        log: () => {},
        error: () => {},
      }),
    ).toBe(0);
    expect(records.some((r) => r.type === "TXT")).toBe(false);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ type: "CNAME", name: "app.example.com", value: "cname.vercel-dns.com", proxied: false });
  });
});
