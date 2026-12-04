import { resolve } from "node:path";

/**
 * Bundle a Worker entry and its imports into one ES module, the way edge
 * runtimes expect: browser/worker export conditions, node:* left as imports
 * (served by the runtime's Node.js compatibility layer).
 */
export async function bundleWorker(baseDir: string, entry: string): Promise<{ code: Uint8Array; nodeBuiltins: boolean }> {
  const { build } = await import("esbuild");
  const result = await build({
    entryPoints: [resolve(baseDir, entry)],
    absWorkingDir: baseDir,
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["browser", "module", "main"],
    external: ["node:*", "cloudflare:*"],
    minifySyntax: true,
    metafile: true,
    logLevel: "silent",
  });
  const out = result.outputFiles[0];
  if (!out) throw new Error(`esbuild produced no output for ${entry}`);
  const nodeBuiltins = Object.values(result.metafile.inputs).some((i) => i.imports.some((imp) => imp.path.startsWith("node:") && imp.external));
  return { code: out.contents, nodeBuiltins };
}
