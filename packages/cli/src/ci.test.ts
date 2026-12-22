import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ciCommand } from "./ci.js";

describe("freeweave ci init", () => {
  it("generates deploy, watch, and backup workflows when a Postgres database is present", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "fw-ci-"));
    writeFileSync(
      join(cwd, "stack.yaml"),
      `project: shop\nusage: personal\ncomponents:\n  maindb: { layer: database, engine: postgres }\n`,
    );
    const out: string[] = [];
    const err: string[] = [];
    const code = await ciCommand(["init"], { cwd, log: (s) => out.push(s), error: (s) => err.push(s) });
    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(existsSync(join(cwd, ".github/workflows/freeweave-deploy.yml"))).toBe(true);
    expect(existsSync(join(cwd, ".github/workflows/freeweave-watch.yml"))).toBe(true);
    expect(existsSync(join(cwd, ".github/workflows/freeweave-backup.yml"))).toBe(true);
    expect(readFileSync(join(cwd, ".github/workflows/freeweave-backup.yml"), "utf8")).toContain("freeweave backup maindb");

    // Re-running without --force skips existing files.
    const out2: string[] = [];
    await ciCommand(["init"], { cwd, log: (s) => out2.push(s), error: (s) => err.push(s) });
    expect(out2.some((l) => l.includes("Skipped .github/workflows/freeweave-deploy.yml"))).toBe(true);
  });
});
