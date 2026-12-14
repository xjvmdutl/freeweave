import { gzipSync } from "node:zlib";
import type { DeployInput } from "@freeweave/core";

/**
 * The Docker build context, packed the way `gcloud builds submit` does: a gzipped tar of the backend's `path`,
 * without what `.dockerignore` excludes (and never `.git`). Cloud Build unpacks it and runs `docker build` there.
 */

export interface SourceFile {
  path: string;
  data: Uint8Array;
}

/** Files under `dir` (relative to stack.yaml) that belong in the build context, paths relative to `dir`. */
export async function buildContext(input: DeployInput, dir: string): Promise<SourceFile[]> {
  const at = (f: string) => (dir ? `${dir}/${f}` : f);
  const all = await input.listFiles(dir || ".");
  let rules: IgnoreRule[] = [];
  if (all.includes(".dockerignore")) rules = parseIgnore(new TextDecoder().decode(await input.readFile(at(".dockerignore"))));
  const keep = all.filter((f) => !f.startsWith(".git/") && !ignored(f, rules));
  return Promise.all(keep.map(async (path) => ({ path, data: await input.readFile(at(path)) })));
}

interface IgnoreRule {
  negate: boolean;
  re: RegExp;
}

/** .dockerignore lines (https://docs.docker.com/build/concepts/context/#dockerignore-files): Go globs with **, and !exceptions. */
export function parseIgnore(text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (let line of text.split(/\r?\n/)) {
    line = line.trim();
    if (!line || line.startsWith("#")) continue;
    const negate = line.startsWith("!");
    if (negate) line = line.slice(1).trim();
    line = line.replace(/^\/+/, "").replace(/\/+$/, "").replace(/^\.\//, "");
    if (!line) continue;
    let re = "";
    for (let i = 0; i < line.length; i++) {
      const c = line[i]!;
      if (c === "*" && line[i + 1] === "*") {
        // "**/" matches any number of directories, including none.
        if (line[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i++;
        }
      } else if (c === "*") re += "[^/]*";
      else if (c === "?") re += "[^/]";
      else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
    rules.push({ negate, re: new RegExp(`^${re}$`) });
  }
  return rules;
}

/** A path is excluded when the last rule matching it, or one of its parent directories, is not an exception. */
export function ignored(path: string, rules: readonly IgnoreRule[]): boolean {
  const parts = path.split("/");
  const prefixes = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
  let out = false;
  for (const rule of rules) if (prefixes.some((p) => rule.re.test(p))) out = !rule.negate;
  return out;
}

/** Scripts a Dockerfile runs directly (`RUN ./gradlew build`) must stay executable; listFiles carries no file modes. */
export function modeOf(path: string): number {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return /^(gradlew|mvnw)$|\.sh$/.test(name) ? 0o755 : 0o644;
}

/** A POSIX ustar archive, gzipped. Long paths use the 155-byte prefix field. */
export function tarGz(files: readonly SourceFile[]): Uint8Array {
  const enc = new TextEncoder();
  const blocks: Uint8Array[] = [];
  for (const f of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    const header = new Uint8Array(512);
    const [prefix, name] = splitPath(enc.encode(f.path), f.path);
    header.set(name, 0);
    writeOctal(header, 100, 8, modeOf(f.path));
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, f.data.length);
    writeOctal(header, 136, 12, 0);
    header.fill(0x20, 148, 156); // checksum counted as spaces
    header[156] = 0x30; // "0": regular file
    header.set(enc.encode("ustar\0"), 257);
    header.set(enc.encode("00"), 263);
    header.set(prefix, 345);
    let sum = 0;
    for (const b of header) sum += b;
    header.set(enc.encode(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
    blocks.push(header, f.data);
    const pad = (512 - (f.data.length % 512)) % 512;
    if (pad) blocks.push(new Uint8Array(pad));
  }
  blocks.push(new Uint8Array(1024));
  const total = blocks.reduce((n, b) => n + b.length, 0);
  const tar = new Uint8Array(total);
  let off = 0;
  for (const b of blocks) {
    tar.set(b, off);
    off += b.length;
  }
  return new Uint8Array(gzipSync(tar));
}

function splitPath(bytes: Uint8Array, path: string): [Uint8Array, Uint8Array] {
  if (bytes.length <= 100) return [new Uint8Array(0), bytes];
  for (let i = bytes.length - 1; i > 0; i--) {
    if (bytes[i] !== 0x2f) continue;
    if (i <= 155 && bytes.length - i - 1 <= 100) return [bytes.slice(0, i), bytes.slice(i + 1)];
  }
  throw new Error(`Path too long for the build archive: ${path}. Add it to .dockerignore or shorten it.`);
}

function writeOctal(buf: Uint8Array, offset: number, length: number, value: number) {
  const s = value.toString(8).padStart(length - 1, "0");
  if (s.length > length - 1) throw new Error("file too large for the build archive (8 GiB)");
  buf.set(new TextEncoder().encode(`${s}\0`), offset);
}
