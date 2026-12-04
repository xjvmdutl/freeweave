import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bundleWorker } from "./bundle.js";

describe("bundleWorker", () => {
  it("bundles a TypeScript entry and its relative imports into one ES module", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fw-bundle-"));
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "greet.ts"), "export const greet = (n: string): string => `hi ${n}`;\n");
    writeFileSync(
      join(dir, "src", "index.ts"),
      'import { greet } from "./greet";\nexport default { fetch(): Response { return new Response(greet("edge")); } };\n',
    );
    const { code, nodeBuiltins } = await bundleWorker(dir, "./src/index.ts");
    const js = new TextDecoder().decode(code);
    expect(js).toContain("hi ${");
    expect(js).toMatch(/export\s*\{[^}]*as default/);
    expect(js).not.toMatch(/from\s*["']\.\/greet["']/);
    expect(js).not.toContain(": string");
    expect(nodeBuiltins).toBe(false);
  });

  it("leaves node:* imports to the runtime and reports them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fw-bundle-"));
    writeFileSync(join(dir, "w.js"), 'import { Buffer } from "node:buffer";\nexport default { fetch() { return new Response(Buffer.from("x").toString("base64")); } };\n');
    const { code, nodeBuiltins } = await bundleWorker(dir, "w.js");
    expect(new TextDecoder().decode(code)).toMatch(/from\s*["']node:buffer["']/);
    expect(nodeBuiltins).toBe(true);
  });
});
