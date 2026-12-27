import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { COMMANDS, commandHelp, HELP, wantsHelp } from "./help.js";

describe("CLI help helpers", () => {
  it("detects --help and -h before a -- separator, and ignores them after --", () => {
    expect(wantsHelp(["--help"])).toBe(true);
    expect(wantsHelp(["-h"])).toBe(true);
    expect(wantsHelp(["--live", "--help"])).toBe(true);
    expect(wantsHelp(["add", "neon", "-h"])).toBe(true);
    expect(wantsHelp(["--", "node", "app.js", "--help"])).toBe(false);
    expect(wantsHelp(["-c", "api", "--", "pytest", "-h"])).toBe(false);
    expect(wantsHelp(["--live"])).toBe(false);
    expect(wantsHelp([])).toBe(false);
  });

  it("returns command-specific usage for every known command and null for unknown ones", () => {
    for (const cmd of COMMANDS) {
      const text = commandHelp(cmd);
      expect(text, `missing help for ${cmd}`).not.toBeNull();
      expect(text).toContain(`freeweave ${cmd}`);
    }
    expect(commandHelp("plan")).toContain("--live");
    expect(commandHelp("run")).toContain("-- <command>");
    expect(commandHelp("not-a-command")).toBeNull();
    expect(HELP).toContain("freeweave --version");
  });

  it("covers every switch case dispatched in index.ts", () => {
    const src = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const cases = [...src.matchAll(/^\s*case "([^"]+)":/gm)].map((m) => m[1]!);
    expect(cases.length).toBeGreaterThan(15);
    for (const c of cases) {
      expect(COMMANDS, `command "${c}" in index.ts is missing from help.ts`).toContain(c);
    }
  });
});
