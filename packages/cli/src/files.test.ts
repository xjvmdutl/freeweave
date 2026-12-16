import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadStackOrError, readStackFile, StackNotFoundError } from "./files.js";

describe("readStackFile / loadStackOrError", () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "freeweave-files-"));
  });
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it("throws StackNotFoundError with a helpful hint instead of raw ENOENT", () => {
    expect(() => readStackFile(cwd, "stack.yaml")).toThrow(StackNotFoundError);
    expect(() => readStackFile(cwd, "stack.yaml")).toThrow(
      "stack.yaml not found. Run `freeweave init` first, or point at one with -f.",
    );
  });

  it("returns null and logs the hint via error() when missing", () => {
    const errors: string[] = [];
    const stack = loadStackOrError(cwd, "custom.yaml", (s) => errors.push(s));
    expect(stack).toBeNull();
    expect(errors).toEqual(["custom.yaml not found. Run `freeweave init` first, or point at one with -f."]);
  });

  it("parses a valid stack file and rethrows parse errors", () => {
    writeFileSync(
      join(cwd, "stack.yaml"),
      "project: demo\nusage: personal\ncomponents:\n  db:\n    layer: database\n    engine: postgres\n",
    );
    expect(readStackFile(cwd, "stack.yaml").project).toBe("demo");

    writeFileSync(join(cwd, "broken.yaml"), "project: demo\ncomponents: {}\n");
    expect(() => loadStackOrError(cwd, "broken.yaml", () => {})).toThrow();
  });
});
