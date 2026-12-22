import { readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { parseStack, type Stack } from "@freeweave/core";

/** Thrown when a command's stack file does not exist. */
export class StackNotFoundError extends Error {
  constructor(file: string) {
    super(`${file} not found. Run \`freeweave init\` first, or point at one with -f.`);
    this.name = "StackNotFoundError";
  }
}

/** Read and parse a stack file, turning a missing file into a friendly hint instead of raw ENOENT. */
export function readStackFile(cwd: string, file: string, env?: string): Stack {
  let text: string;
  try {
    text = readFileSync(resolve(cwd, file), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      throw new StackNotFoundError(file);
    }
    throw e;
  }
  return parseStack(text, { env });
}

/** Read and parse a stack file, or report a missing file / invalid env via `error` and return null. */
export function loadStackOrError(cwd: string, file: string, error: (s: string) => void, env?: string): Stack | null {
  try {
    return readStackFile(cwd, file, env);
  } catch (e) {
    if (e instanceof StackNotFoundError || (e instanceof Error && e.message.startsWith("Invalid environment name"))) {
      error(e.message);
      return null;
    }
    throw e;
  }
}

/** Every file under `dir` (relative to baseDir), as sorted "/"-separated paths relative to `dir`. */
export async function listFilesUnder(baseDir: string, dir: string): Promise<string[]> {
  const root = resolve(baseDir, dir);
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => relative(root, resolve(e.parentPath ?? (e as unknown as { path: string }).path, e.name)).split(sep).join("/"))
    .sort();
}
