import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { ignored, modeOf, parseIgnore, tarGz } from "./source.js";

describe(".dockerignore", () => {
  const rules = parseIgnore("# comment\n/build\nnode_modules/\n**/*.log\n*.md\n!README.md\n.gradle\n");
  it.each([
    ["build/libs/app.jar", true],
    ["src/build.gradle", false],
    ["node_modules/x/index.js", true],
    ["logs/a/b.log", true],
    ["b.log", true],
    ["NOTES.md", true],
    ["README.md", false],
    ["docs/NOTES.md", false],
    [".gradle/cache", true],
    ["Dockerfile", false],
  ])("%s → %s", (path, out) => expect(ignored(path, rules)).toBe(out));
});

describe("tarGz", () => {
  it("writes ustar headers with valid checksums, modes and long paths in the prefix field", () => {
    const longPath = `${"d".repeat(120)}/${"f".repeat(90)}.txt`;
    const tar = gunzipSync(tarGz([{ path: "gradlew", data: new Uint8Array([1, 2, 3]) }, { path: longPath, data: new Uint8Array(600) }]));
    expect(tar.length).toBe(512 + 512 + 512 + 1024 + 1024);
    // Sorted by path: the long one first (512-byte header, 1,024 bytes of data), then gradlew.
    const long = tar.subarray(0, 512);
    expect(long.subarray(345, 345 + 120).toString()).toBe("d".repeat(120));
    expect(long.subarray(0, 94).toString()).toBe(`${"f".repeat(90)}.txt`);
    expect(tar.subarray(1536, 1543).toString()).toBe("gradlew");
    for (const h of [long, tar.subarray(1536, 2048)]) {
      const stored = parseInt(h.subarray(148, 154).toString(), 8);
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i]!;
      expect(stored).toBe(sum);
      expect(h.subarray(257, 262).toString()).toBe("ustar");
    }
    expect(modeOf("gradlew")).toBe(0o755);
    expect(modeOf("scripts/run.sh")).toBe(0o755);
    expect(modeOf("build.gradle")).toBe(0o644);
  });

  it("refuses a path that fits neither field", () => {
    expect(() => tarGz([{ path: "x".repeat(300), data: new Uint8Array() }])).toThrow(/too long/);
  });
});
