import type { DeployInput } from "@freeweave/core";

/** Requirement names in requirements.txt / pyproject.toml, lower-case, `_` and `.` normalised to `-`. */
export function pythonRequirements(text: string): Set<string> {
  const names = new Set<string>();
  // Bare names at the start of a line (requirements.txt, Poetry tables) and quoted ones (PEP 621 arrays).
  const matches = [...text.matchAll(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)(\[[^\]\n]*\])?/gm), ...text.matchAll(/["']([A-Za-z0-9][A-Za-z0-9._-]*)(\[[^\]\n]*\])?/g)];
  for (const m of matches) {
    const name = m[1]!.toLowerCase().replace(/[._]/g, "-");
    names.add(name);
    if (m[2]) for (const extra of m[2].slice(1, -1).split(",")) names.add(`${name}[${extra.trim().toLowerCase()}]`);
  }
  return names;
}

/** `main` (relative to stack.yaml) relative to the service's `path`: `./api/app/main.py` with `path: ./api` → `app/main.py`. */
export function relativeToPath(main: string, dir: string): string {
  const rel = main.replace(/^\.\//, "");
  return dir && rel.startsWith(`${dir}/`) ? rel.slice(dir.length + 1) : rel;
}

/** `app/main.py` → `app.main`. */
export function pythonModule(file: string): string {
  return file.replace(/\.py$/, "").split("/").join(".");
}

/**
 * Build and start commands for Render's native Python runtime: `build`/`start` from stack.yaml,
 * otherwise derived from the files in `path`:
 * - install: `uv.lock` → `uv sync --frozen` (Render adds uv when it sees uv.lock), `poetry.lock` →
 *   `poetry install --no-root` (Poetry is preinstalled), `requirements.txt` → `pip install -r`,
 *   else `pyproject.toml` → `pip install .`. With uv or Poetry the start command runs through it.
 * - start: FastAPI with uvicorn → `uvicorn <module>:app`, Flask with gunicorn → `gunicorn <module>:app`,
 *   Django with gunicorn → `gunicorn <project>.wsgi` (project from manage.py), otherwise
 *   `python <main>`. All bind 0.0.0.0:$PORT, as Render requires.
 */
export async function pythonCommands(input: DeployInput): Promise<{ buildCommand: string; startCommand: string }> {
  const spec = input.spec;
  if (spec.layer !== "backend") throw new Error("Only backends have build and start commands.");
  if (spec.build && spec.start) return { buildCommand: spec.build, startCommand: spec.start };
  const dir = (spec.path ?? "").replace(/^\.\/?/, "").replace(/\/$/, "");
  const at = (f: string) => (dir ? `${dir}/${f}` : f);
  const read = (f: string) => input.readFile(at(f)).then((b) => new TextDecoder().decode(b), () => undefined);

  const [requirements, pyproject, uvLock, poetryLock] = await Promise.all([read("requirements.txt"), read("pyproject.toml"), read("uv.lock"), read("poetry.lock")]);
  if (requirements === undefined && pyproject === undefined) {
    throw new Error(`No ${at("requirements.txt")} or ${at("pyproject.toml")} next to stack.yaml to infer how to build ${input.component}; set its build and start commands.`);
  }

  let install: string;
  let run = "";
  if (uvLock !== undefined) {
    install = "uv sync --frozen";
    run = "uv run ";
  } else if (poetryLock !== undefined) {
    install = "poetry install --no-root";
    run = "poetry run ";
  } else if (requirements !== undefined) install = "pip install -r requirements.txt";
  else install = "pip install .";

  const deps = pythonRequirements(`${requirements ?? ""}\n${pyproject ?? ""}`);
  const has = (...names: string[]) => names.some((n) => deps.has(n));
  const exists = async (f: string) => (await read(f)) !== undefined;
  const entry = spec.main ? relativeToPath(spec.main, dir) : await firstExisting(["main.py", "app.py", "app/main.py", "src/main.py", "server.py"], exists);
  const mod = entry ? pythonModule(entry) : undefined;
  const bind = "--host 0.0.0.0 --port $PORT";

  let start = spec.start;
  if (!start && has("fastapi")) {
    if (!mod) throw new Error(`Can't find ${input.component}'s FastAPI module: set main (e.g. ./main.py) or start.`);
    if (!has("uvicorn", "uvicorn[standard]", "fastapi[standard]", "fastapi[all]")) {
      throw new Error(`${input.component} uses FastAPI but doesn't list uvicorn (or fastapi[standard]); add it, or set start.`);
    }
    start = `${run}uvicorn ${mod}:app ${bind}`;
  }
  if (!start && has("flask")) {
    if (!mod) throw new Error(`Can't find ${input.component}'s Flask module: set main (e.g. ./app.py) or start.`);
    if (!has("gunicorn")) throw new Error(`${input.component} uses Flask but doesn't list gunicorn; add it (Flask's own server isn't for production), or set start.`);
    start = `${run}gunicorn ${mod}:app --bind 0.0.0.0:$PORT`;
  }
  if (!start && has("django")) {
    const project = (await read("manage.py"))?.match(/["']([A-Za-z_][A-Za-z0-9_]*)\.settings["']/)?.[1];
    if (!project || !has("gunicorn")) {
      throw new Error(`${input.component} is a Django app: list gunicorn and set start (e.g. gunicorn mysite.wsgi --bind 0.0.0.0:$PORT).`);
    }
    start = `${run}gunicorn ${project}.wsgi --bind 0.0.0.0:$PORT`;
  }
  if (!start && entry) start = `${run}python ${entry}`;
  if (!start) throw new Error(`Can't tell how to start ${input.component}: set main (e.g. ./main.py) or start.`);
  return { buildCommand: spec.build ?? install, startCommand: start };
}

async function firstExisting(files: string[], exists: (f: string) => Promise<boolean>): Promise<string | undefined> {
  for (const f of files) if (await exists(f)) return f;
  return undefined;
}
