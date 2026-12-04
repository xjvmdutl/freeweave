import { readdir } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";

/** Every file under `dir` (relative to baseDir), as sorted "/"-separated paths relative to `dir`. */
export async function listFilesUnder(baseDir: string, dir: string): Promise<string[]> {
  const root = resolve(baseDir, dir);
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => relative(root, resolve(e.parentPath ?? (e as unknown as { path: string }).path, e.name)).split(sep).join("/"))
    .sort();
}
