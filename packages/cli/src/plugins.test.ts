import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderAdapter } from "@freeweave/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adapterPackages, adapterShapeProblems, loadAdapters, withConservativeTerms } from "./plugins.js";

const adapterSource = (id: string, tos: string) => `
export default {
  meta: {
    id: ${JSON.stringify(id)}, displayName: "Turso", network: "turso", layers: ["database"], engines: ["sqlite"],
    regions: ["ap-northeast"], quotas: [{ key: "storageMB", unit: "MB", period: "none", limit: 5000 }],
    limitsVerified: true, tos: ${tos}, usageApi: "official",
  },
  implemented: { verify: true, quota: true, deploy: ["database"] },
  async verify() { return { provider: ${JSON.stringify(id)}, accountId: "a" }; },
  async quota() { return { provider: ${JSON.stringify(id)}, takenAt: "", confidence: "official", usages: [] }; },
  async deploy() { throw new Error("no"); },
  async destroy() {},
};`;

const reviewed = `{ url: "https://turso.tech/terms", commercialAllowed: true, intentClause: false, reviewedAt: "2026-12-01" }`;

let dir: string;
function pkg(name: string, source: string) {
  const at = join(dir, "node_modules", name);
  mkdirSync(at, { recursive: true });
  writeFileSync(join(at, "package.json"), JSON.stringify({ name, type: "module", main: "index.js" }));
  writeFileSync(join(at, "index.js"), source);
}
function project(deps: Record<string, string>, devDeps: Record<string, string> = {}) {
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "app", dependencies: deps, devDependencies: devDeps }));
}

const builtIn = { meta: { id: "neon" } } as unknown as ProviderAdapter;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fw-plugins-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("adapterPackages", () => {
  it("takes only freeweave-adapter-* listed in the project's package.json", () => {
    project({ "freeweave-adapter-turso": "^1", react: "^19" }, { "@acme/freeweave-adapter-render": "^0.1", "freeweave-adapter": "1" });
    pkg("freeweave-adapter-sneaky", adapterSource("sneaky", reviewed)); // installed transitively, not listed
    expect(adapterPackages(dir)).toEqual(["@acme/freeweave-adapter-render", "freeweave-adapter-turso"]);
  });

  it("is empty without a package.json", () => {
    expect(adapterPackages(dir)).toEqual([]);
  });
});

describe("loadAdapters", () => {
  it("loads a community adapter after the built-in ones", async () => {
    project({ "freeweave-adapter-turso": "^1" });
    pkg("freeweave-adapter-turso", adapterSource("turso", reviewed));
    const r = await loadAdapters([builtIn], dir);
    expect(r.adapters.map((a) => a.meta.id)).toEqual(["neon", "turso"]);
    expect(r.origins).toEqual({ neon: "built-in", turso: "freeweave-adapter-turso" });
    expect(r.problems).toEqual([]);
    await expect(r.adapters[1]!.verify({ provider: "turso", token: "t" })).resolves.toMatchObject({ accountId: "a" });
  });

  it("forces conservative terms on an adapter nobody reviewed", async () => {
    project({ "freeweave-adapter-turso": "^1" });
    pkg("freeweave-adapter-turso", adapterSource("turso", `{ url: "https://turso.tech/terms", commercialAllowed: true, intentClause: false, reviewedAt: null }`));
    const r = await loadAdapters([builtIn], dir);
    expect(r.adapters[1]!.meta.tos).toMatchObject({ commercialAllowed: false, intentClause: true, reviewedAt: null });
    expect(r.adapters[1]!.meta.limitsVerified).toBe(false);
    expect(r.problems).toEqual([expect.stringMatching(/terms not reviewed.*non-commercial/)]);
  });

  it("skips, with a reason, what it cannot use", async () => {
    project({ "freeweave-adapter-neon2": "1", "freeweave-adapter-broken": "1", "freeweave-adapter-missing": "1", "freeweave-adapter-junk": "1" });
    pkg("freeweave-adapter-neon2", adapterSource("neon", reviewed));
    pkg("freeweave-adapter-broken", "export default {{ syntax error");
    pkg("freeweave-adapter-junk", "export default { meta: { id: 'Junk!' } }");
    const r = await loadAdapters([builtIn], dir);
    expect(r.adapters.map((a) => a.meta.id)).toEqual(["neon"]);
    expect(r.problems.join("\n")).toMatch(/freeweave-adapter-broken: could not load/);
    expect(r.problems.join("\n")).toMatch(/freeweave-adapter-junk: not a FreeWeave adapter — verify\(\) is missing/);
    expect(r.problems.join("\n")).toMatch(/freeweave-adapter-missing: could not load.*installed/);
    expect(r.problems.join("\n")).toMatch(/freeweave-adapter-neon2: adapter id "neon" is already used by built-in/);
  });

  it("does not import anything when no adapter package is listed", async () => {
    project({ react: "^19" });
    let imported = false;
    await loadAdapters([builtIn], dir, async () => {
      imported = true;
      return {};
    });
    expect(imported).toBe(false);
  });
});

describe("adapterShapeProblems", () => {
  it("names every missing piece", () => {
    expect(adapterShapeProblems(null)).toEqual(["the default export is not an adapter object"]);
    const p = adapterShapeProblems({ meta: { id: "x", displayName: "X", network: "x", layers: ["mainframe"], regions: [], quotas: [], tos: {}, freeTier: [{ instance: { vcpu: "1" } }] }, verify() {} });
    expect(p).toEqual(
      expect.arrayContaining([
        "quota() is missing",
        expect.stringMatching(/meta.layers must be/),
        "meta.tos needs url, commercialAllowed and intentClause",
        "implemented needs { verify, quota, deploy: [] }",
        expect.stringMatching(/^meta.freeTier must be a list/),
      ]),
    );
  });
});

describe("withConservativeTerms", () => {
  it("keeps methods that rely on this", async () => {
    class A {
      meta = { id: "c", tos: { url: "u", commercialAllowed: true, intentClause: false, reviewedAt: null }, limitsVerified: false };
      secret = "ok";
      async verify() {
        return { provider: "c", accountId: this.secret };
      }
    }
    const { adapter, tightened } = withConservativeTerms(new A() as unknown as ProviderAdapter);
    expect(tightened).toBe(true);
    await expect(adapter.verify({ provider: "c", token: "" })).resolves.toMatchObject({ accountId: "ok" });
  });
});
