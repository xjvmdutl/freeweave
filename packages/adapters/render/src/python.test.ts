import { describe, expect, it } from "vitest";
import { pythonCommands, pythonModule, pythonRequirements, relativeToPath } from "./python.js";

const base = (spec: Record<string, unknown>, map: Record<string, string>) =>
  ({
    project: "taro",
    component: "api",
    spec: { layer: "backend", runtime: "python", path: "./backend", bundle: true, hyperdrive: true, consumes: [], durableObjects: [], ingress: "public", publicPaths: [], schedules: [], env: {}, ...spec },
    resourceName: "taro-api",
    env: {},
    secretEnvKeys: [],
    dependencies: [],
    baseDir: "/tmp",
    readFile: async (p: string) => {
      if (!(p in map)) throw new Error(`ENOENT ${p}`);
      return new TextEncoder().encode(map[p]);
    },
    listFiles: async () => [],
    log: () => {},
  }) as Parameters<typeof pythonCommands>[0];

describe("pythonRequirements", () => {
  it("reads names and extras from requirements.txt and pyproject.toml", () => {
    expect([...pythonRequirements("Flask==3.0\n# comment\ngunicorn>=22\nuvicorn[standard]\n-r base.txt\n")]).toEqual(["flask", "gunicorn", "uvicorn", "uvicorn[standard]"]);
    const toml = '[project]\ndependencies = [\n  "fastapi[standard]>=0.115",\n  "SQLAlchemy",\n]\n[tool.poetry.dependencies]\nDjango = "^5"\n';
    const deps = pythonRequirements(toml);
    for (const n of ["fastapi", "fastapi[standard]", "sqlalchemy", "django"]) expect(deps.has(n)).toBe(true);
  });
});

describe("module paths", () => {
  it("makes main relative to path and turns it into a module", () => {
    expect(relativeToPath("./backend/app/main.py", "backend")).toBe("app/main.py");
    expect(relativeToPath("./main.py", "")).toBe("main.py");
    expect(pythonModule("app/main.py")).toBe("app.main");
  });
});

describe("pythonCommands", () => {
  it("starts FastAPI with uvicorn on $PORT, finding the entry file", async () => {
    expect(await pythonCommands(base({}, { "backend/requirements.txt": "fastapi\nuvicorn\n", "backend/app/main.py": "" }))).toEqual({
      buildCommand: "pip install -r requirements.txt",
      startCommand: "uvicorn app.main:app --host 0.0.0.0 --port $PORT",
    });
  });

  it("runs through uv or Poetry when they lock the dependencies", async () => {
    const uv = await pythonCommands(base({ main: "./backend/main.py" }, { "backend/pyproject.toml": 'dependencies = ["fastapi[standard]"]', "backend/uv.lock": "" }));
    expect(uv).toEqual({ buildCommand: "uv sync --frozen", startCommand: "uv run uvicorn main:app --host 0.0.0.0 --port $PORT" });
    const poetry = await pythonCommands(base({ path: undefined }, { "pyproject.toml": 'flask = "^3"\ngunicorn = "*"', "poetry.lock": "", "app.py": "" }));
    expect(poetry).toEqual({ buildCommand: "poetry install --no-root", startCommand: "poetry run gunicorn app:app --bind 0.0.0.0:$PORT" });
  });

  it("starts Django with gunicorn and the project from manage.py", async () => {
    const manage = 'os.environ.setdefault("DJANGO_SETTINGS_MODULE", "mysite.settings")';
    expect(await pythonCommands(base({}, { "backend/requirements.txt": "Django\ngunicorn", "backend/manage.py": manage }))).toEqual({
      buildCommand: "pip install -r requirements.txt",
      startCommand: "gunicorn mysite.wsgi --bind 0.0.0.0:$PORT",
    });
  });

  it("falls back to python <main>, and pip install . for a bare pyproject", async () => {
    expect(await pythonCommands(base({ main: "./backend/bot.py" }, { "backend/pyproject.toml": 'dependencies = ["aiohttp"]' }))).toEqual({
      buildCommand: "pip install .",
      startCommand: "python bot.py",
    });
  });

  it("uses build and start from stack.yaml", async () => {
    expect(await pythonCommands(base({ build: "make", start: "./run" }, {}))).toEqual({ buildCommand: "make", startCommand: "./run" });
    expect(await pythonCommands(base({ start: "hypercorn main:app" }, { "backend/requirements.txt": "quart" }))).toEqual({
      buildCommand: "pip install -r requirements.txt",
      startCommand: "hypercorn main:app",
    });
  });

  it("explains what is missing", async () => {
    await expect(pythonCommands(base({}, {}))).rejects.toThrow(/No backend\/requirements\.txt or backend\/pyproject\.toml/);
    await expect(pythonCommands(base({}, { "backend/requirements.txt": "fastapi", "backend/main.py": "" }))).rejects.toThrow(/doesn't list uvicorn/);
    await expect(pythonCommands(base({}, { "backend/requirements.txt": "flask", "backend/app.py": "" }))).rejects.toThrow(/doesn't list gunicorn/);
    await expect(pythonCommands(base({}, { "backend/requirements.txt": "django" }))).rejects.toThrow(/Django app/);
    await expect(pythonCommands(base({}, { "backend/requirements.txt": "requests" }))).rejects.toThrow(/Can't tell how to start/);
  });
});
