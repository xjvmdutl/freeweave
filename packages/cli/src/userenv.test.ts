import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadUserEnv, parseDotenv } from "./userenv.js";

describe("loadUserEnv", () => {
  it("reads a .env next to stack.yaml, with the real environment winning", () => {
    const dir = mkdtempSync(join(tmpdir(), "fw-env-"));
    writeFileSync(join(dir, ".env"), "# secrets\nJWT_SECRET=from-file\nMAIL_PASSWORD='a b c'\n");
    expect(loadUserEnv(dir, { JWT_SECRET: "from-shell" })).toMatchObject({ JWT_SECRET: "from-shell", MAIL_PASSWORD: "a b c" });
  });

  it("works without a .env", () => {
    expect(loadUserEnv(mkdtempSync(join(tmpdir(), "fw-env-")), { A: "1" })).toEqual({ A: "1" });
  });
});

describe("parseDotenv", () => {
  it("handles comments, export and quotes", () => {
    expect(parseDotenv('export A=1\nB="two words"\n# C=3\nD=4 # note\n')).toMatchObject({ A: "1", B: "two words", D: "4" });
  });
});
