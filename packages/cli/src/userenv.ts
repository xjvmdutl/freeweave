import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as util from "node:util";

/**
 * Values for `${env.NAME}` in stack.yaml: a .env next to it, overridden by the environment `up`
 * runs in. Never logged; the executor passes every one of them as a secret.
 */
export function loadUserEnv(baseDir: string, env: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> {
  const file = join(baseDir, ".env");
  const fromFile = existsSync(file) ? parseDotenv(readFileSync(file, "utf8")) : {};
  return { ...fromFile, ...env };
}

export function parseDotenv(text: string): Record<string, string> {
  const native = (util as { parseEnv?: (s: string) => Record<string, string> }).parseEnv;
  if (native) return native(text);
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2]!;
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, "");
    out[m[1]!] = v;
  }
  return out;
}
