import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseStack } from "@freeweave/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detect } from "./detect.js";

let root: string;
const write = (rel: string, text: string) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};
const pkg = (rel: string, body: Record<string, unknown>) => write(join(rel, "package.json"), JSON.stringify(body));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "fw-detect-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("freeweave detect", () => {
  it("drafts a Vite app, a Hono Worker with D1 and R2 from a monorepo", () => {
    pkg(".", { name: "@acme/shop", private: true, workspaces: ["apps/*"] });
    pkg("apps/web", { name: "web", dependencies: { react: "19" }, devDependencies: { vite: "6", "@vitejs/plugin-react": "4" } });
    write("apps/web/.env.example", "VITE_API_BASE_URL=http://localhost:8787\n");
    pkg("apps/api", { name: "api", dependencies: { hono: "4" }, devDependencies: { wrangler: "4" } });
    write("apps/api/wrangler.toml", 'name = "api"\nmain = "src/worker.ts"\n[[d1_databases]]\nbinding = "DB"\n[[r2_buckets]]\nbinding = "FILES"\n');

    const { draft, yaml } = detect(root);
    const stack = parseStack(yaml);
    expect(stack.project).toBe("shop");
    expect(stack.components).toMatchObject({
      web: { layer: "frontend", framework: "react", dist: "./apps/web/dist", spa: true, env: { VITE_API_BASE_URL: "${api.url}" } },
      api: { layer: "backend", runtime: "node-edge", main: "./apps/api/src/worker.ts" },
      db: { layer: "database", engine: "sqlite" },
      files: { layer: "storage" },
    });
    expect(yaml).toMatch(/api: {2}# edge backend in apps\/api \(wrangler config\)/);
    expect(draft.notes).toEqual([]);
  });

  it("drafts a queue from wrangler config and wires its producer and consumer", () => {
    pkg(".", { name: "mail", private: true });
    pkg("apps/api", { name: "api", dependencies: { hono: "4" } });
    write("apps/api/wrangler.toml", 'name = "api"\nmain = "src/index.ts"\n[[queues.producers]]\nbinding = "JOBS"\nqueue = "mail-jobs"\n');
    pkg("apps/sender", { name: "sender" });
    write("apps/sender/wrangler.jsonc", '{ "name": "sender", "main": "src/index.ts", "queues": { "consumers": [{ "queue": "mail-jobs" }] } }');

    const stack = parseStack(detect(root).yaml);
    expect(stack.components).toMatchObject({
      api: { layer: "backend", env: { JOBS_QUEUE: "${jobs.name}" }, consumes: [] },
      sender: { layer: "backend", consumes: ["jobs"] },
      jobs: { layer: "queue", expectedMessagesPerDay: 1000 },
    });
  });

  it("drafts a FastAPI backend with Postgres next to a Vite frontend", () => {
    pkg("web", { name: "web", dependencies: { react: "19" }, devDependencies: { vite: "6" } });
    write("backend/requirements.txt", "fastapi==0.115\nuvicorn[standard]\npsycopg[binary]\n");
    write("backend/app/main.py", "");
    write("backend/.env.example", "DATABASE_URL=\n");

    const { draft, yaml } = detect(root);
    const stack = parseStack(yaml);
    expect(stack.components).toMatchObject({
      api: { layer: "backend", runtime: "python", main: "./backend/app/main.py", path: "./backend", env: { DATABASE_URL: "${db.url}" } },
      db: { layer: "database", engine: "postgres" },
      web: { layer: "frontend", env: { VITE_API_URL: "${api.url}" } },
    });
    expect(yaml).toMatch(/# repo: https:\/\/github\.com\/you\/app/);
    expect(draft.notes.join("\n")).toMatch(/set `repo:`/);
  });

  it("drafts a Django project at the repo root without a main file", () => {
    write("pyproject.toml", '[project]\nname = "shop"\ndependencies = ["Django>=5", "gunicorn", "pymongo"]\n');
    write("manage.py", "");

    const { draft, yaml } = detect(root);
    expect(draft.project).toBe("shop");
    const stack = parseStack(yaml);
    expect(stack.components.api).toMatchObject({ layer: "backend", runtime: "python" });
    expect(stack.components.api).not.toHaveProperty("main");
    expect(stack.components.db).toMatchObject({ layer: "database", engine: "mongodb" });
    expect(draft.notes.join("\n")).not.toMatch(/no entry file/);
  });

  it("wires OTLP into a Python backend that uses the OpenTelemetry exporter", () => {
    write("requirements.txt", "flask\ngunicorn\nopentelemetry-distro\nopentelemetry-exporter-otlp-proto-http\n");
    write("app.py", "");
    const stack = parseStack(detect(root).yaml);
    expect(stack.components.api).toMatchObject({ runtime: "python", env: { OTEL_EXPORTER_OTLP_ENDPOINT: "${obs.otlpUrl}" } });
    expect(stack.components.obs).toMatchObject({ layer: "observability" });
  });

  it("drafts a QStash queue on Upstash for the QStash SDK and wires its env", () => {
    pkg(".", { name: "todo", dependencies: { express: "5", "@upstash/qstash": "2" } });
    write("src/index.ts", "");
    const stack = parseStack(detect(root).yaml);
    expect(stack.components.jobs).toMatchObject({ layer: "queue", pin: "upstash", expectedMessagesPerDay: 100 });
    expect(stack.components.api).toMatchObject({
      env: { QSTASH_URL: "${jobs.url}", QSTASH_TOKEN: "${jobs.token}", QSTASH_CURRENT_SIGNING_KEY: "${jobs.currentSigningKey}", QSTASH_NEXT_SIGNING_KEY: "${jobs.nextSigningKey}" },
    });
    expect(stack.components.api).toMatchObject({ consumes: [] });
  });

  it("drafts an observability component for an OpenTelemetry exporter and wires the OTLP env", () => {
    pkg(".", { name: "todo", dependencies: { express: "5", "@opentelemetry/sdk-node": "0.57", "@opentelemetry/exporter-trace-otlp-http": "0.57" } });
    write("src/index.ts", "");

    const stack = parseStack(detect(root).yaml);
    expect(stack.components).toMatchObject({
      api: { layer: "backend", env: { OTEL_EXPORTER_OTLP_ENDPOINT: "${obs.otlpUrl}", OTEL_EXPORTER_OTLP_HEADERS: "${obs.otlpHeaders}" } },
      obs: { layer: "observability", expectedLogsGBPerMonth: 1, expectedTracesGBPerMonth: 1, expectedActiveSeries: 1000 },
    });
  });

  it("drafts an email component for Resend, Brevo, and Nodemailer and wires MAIL env", () => {
    pkg(".", { name: "tarot", dependencies: { express: "5", resend: "4" } });
    write("src/index.ts", "");
    let res = detect(root);
    let stack = parseStack(res.yaml);
    expect(stack.components).toMatchObject({
      api: { layer: "backend", env: { RESEND_API_KEY: "${mail.apiKey}", MAIL_FROM: "${mail.from}" } },
      mail: { layer: "email", pin: "resend", expectedEmailsPerDay: 50 },
    });

    pkg(".", { name: "tarot", dependencies: { express: "5", "@getbrevo/brevo": "2" } });
    res = detect(root);
    stack = parseStack(res.yaml);
    expect(stack.components).toMatchObject({
      api: { layer: "backend", env: { BREVO_API_KEY: "${mail.apiKey}", MAIL_FROM: "${mail.from}" } },
      mail: { layer: "email", pin: "brevo", expectedEmailsPerDay: 50 },
    });

    pkg(".", { name: "tarot", dependencies: { express: "5", nodemailer: "6" } });
    res = detect(root);
    stack = parseStack(res.yaml);
    expect(stack.components.mail).toMatchObject({ layer: "email", expectedEmailsPerDay: 50 });
    expect("pin" in stack.components.mail! ? stack.components.mail.pin : undefined).toBeUndefined();
    expect(stack.components.api).toMatchObject({ env: { MAIL_API_KEY: "${mail.apiKey}", MAIL_FROM: "${mail.from}" } });
    expect(res.draft.notes.some((n) => n.includes("SMTP"))).toBe(true);
  });

  it("drafts an email component for Python resend in pyproject.toml", () => {
    write("pyproject.toml", '[project]\nname = "mailer"\ndependencies = ["fastapi", "resend>=2.0"]\n');
    write("main.py", "");
    const stack = parseStack(detect(root).yaml);
    expect(stack.components).toMatchObject({
      api: { layer: "backend", runtime: "python", env: { RESEND_API_KEY: "${mail.apiKey}", MAIL_FROM: "${mail.from}" } },
      mail: { layer: "email", pin: "resend", expectedEmailsPerDay: 50 },
    });
  });

  it("drafts Express + Prisma Postgres and wires DATABASE_URL from .env.example", () => {
    pkg(".", { name: "todo", dependencies: { express: "5", "@prisma/client": "6" }, devDependencies: { prisma: "6" } });
    write("src/index.ts", "");
    write("prisma/schema.prisma", 'datasource db {\n  provider = "postgresql"\n  url = env("POSTGRES_URL")\n}\n');
    write(".env.example", "POSTGRES_URL=\nPORT=3000\n");

    const stack = parseStack(detect(root).yaml);
    expect(stack.components).toEqual({
      api: expect.objectContaining({ layer: "backend", runtime: "node", main: "./src/index.ts", env: { POSTGRES_URL: "${db.url}" } }),
      db: expect.objectContaining({ layer: "database", engine: "postgres" }),
    });
  });

  it("drafts Express + Mongoose as MongoDB and wires MONGODB_URI", () => {
    pkg(".", { name: "notes", dependencies: { express: "5", mongoose: "8" } });
    write("src/server.js", "");
    write(".env.example", "MONGO_URL=\nPORT=3000\n");

    const stack = parseStack(detect(root).yaml);
    expect(stack.components).toEqual({
      api: expect.objectContaining({ layer: "backend", runtime: "node", env: { MONGO_URL: "${db.url}" } }),
      db: expect.objectContaining({ layer: "database", engine: "mongodb" }),
    });
  });

  it("reads a Prisma mongodb datasource", () => {
    pkg(".", { name: "app", dependencies: { express: "5", "@prisma/client": "6" } });
    write("src/index.ts", "");
    write("prisma/schema.prisma", 'datasource db {\n  provider = "mongodb"\n  url = env("DATABASE_URL")\n}\n');

    const stack = parseStack(detect(root).yaml);
    expect(stack.components.db).toMatchObject({ layer: "database", engine: "mongodb" });
    expect(stack.components.api).toMatchObject({ env: { DATABASE_URL: "${db.url}" } });
  });

  it("drafts MySQL from mysql2 or a Prisma MySQL datasource and wires the right URL", () => {
    pkg(".", { name: "todo", dependencies: { express: "5", mysql2: "3" } });
    write("src/index.ts", "");
    let stack = parseStack(detect(root).yaml);
    expect(stack.components.db).toMatchObject({ layer: "database", engine: "mysql" });
    expect(stack.components.api).toMatchObject({ env: { DATABASE_URL: "${db.url}" } });

    pkg(".", { name: "todo", dependencies: { express: "5", "@prisma/client": "6" }, devDependencies: { prisma: "6" } });
    write("prisma/schema.prisma", 'datasource db {\n  provider = "mysql"\n  url = env("DATABASE_URL")\n}\n');
    stack = parseStack(detect(root).yaml);
    expect(stack.components.db).toMatchObject({ engine: "mysql" });
    expect(stack.components.api).toMatchObject({ env: { DATABASE_URL: "${db.prismaUrl}" } });
  });

  it("drafts a Redis cache next to the main database and wires its URL", () => {
    pkg(".", { name: "shop", dependencies: { express: "5", mysql2: "3", ioredis: "5" } });
    write("src/index.js", "");
    let stack = parseStack(detect(root).yaml);
    expect(stack.components.db).toMatchObject({ layer: "database", engine: "mysql" });
    expect(stack.components.cache).toMatchObject({ layer: "database", engine: "redis", expectedSizeMB: 10 });
    expect(stack.components.api).toMatchObject({ env: { DATABASE_URL: "${db.url}", REDIS_URL: "${cache.redisUrl}" } });

    write(".env.example", "CACHE_URL=\n");
    expect(parseStack(detect(root).yaml).components.api).toMatchObject({ env: { CACHE_URL: "${cache.redisUrl}" } });
  });

  it("wires the REST URL and token for the Upstash Redis SDK, and redis-py in a Python app", () => {
    pkg(".", { name: "edge", dependencies: { hono: "4", "@upstash/redis": "1" } });
    write("src/index.ts", "");
    let res = detect(root);
    let stack = parseStack(res.yaml);
    expect(stack.components.cache).toMatchObject({ engine: "redis" });
    expect(stack.components.api).toMatchObject({ runtime: "node-edge", env: { UPSTASH_REDIS_REST_URL: "${cache.url}", UPSTASH_REDIS_REST_TOKEN: "${cache.token}" } });
    expect(res.yaml).not.toContain("TCP");

    rmSync(join(root, "package.json"));
    write("requirements.txt", "fastapi\nredis\n");
    write("main.py", "");
    stack = parseStack(detect(root).yaml);
    expect(stack.components.cache).toMatchObject({ engine: "redis" });
    expect(stack.components.api).toMatchObject({ runtime: "python", env: { REDIS_URL: "${cache.redisUrl}" } });
  });

  it("warns that a Worker can't use a TCP Redis client", () => {
    pkg(".", { name: "edge", dependencies: { hono: "4", ioredis: "5" } });
    write("src/index.ts", "");
    expect(detect(root).yaml).toMatch(/NOTE: A Worker can't open Redis TCP connections/);
  });

  it("flags what a static deploy cannot do instead of guessing", () => {
    pkg(".", { name: "blog", dependencies: { next: "15", "drizzle-orm": "1" } });
    write("next.config.mjs", "export default {}");
    write("drizzle.config.ts", 'export default { dialect: "mysql" }');

    const { draft, yaml } = detect(root);
    expect(draft.notes.join("\n")).toMatch(/Next.js without `output: "export"`/);
    expect(draft.notes.join("\n")).not.toMatch(/MySQL/);
    expect(parseStack(yaml).components.db).toMatchObject({ layer: "database", engine: "mysql" });
    expect(yaml).toMatch(/# NOTE: .*Next\.js/);
    expect(parseStack(yaml).components.web).toMatchObject({ framework: "nextjs", dist: "./out" });
  });

  it("names several frontends after their folders and skips node_modules", () => {
    pkg(".", { name: "multi", private: true });
    pkg("apps/admin", { dependencies: { vue: "3" }, devDependencies: { vite: "6" } });
    pkg("apps/site", { dependencies: { astro: "5" } });
    pkg("node_modules/next", { name: "next", dependencies: { react: "19" } });
    const stack = parseStack(detect(root).yaml);
    expect(Object.keys(stack.components).sort()).toEqual(["admin", "site"]);
    expect(stack.components.admin).toMatchObject({ framework: "vue" });
    expect(stack.components.site).toMatchObject({ framework: "astro", spa: false });
  });

  it("says so when it finds nothing", () => {
    pkg(".", { name: "lib", dependencies: { lodash: "4" } });
    const { draft, yaml } = detect(root);
    expect(draft.components).toEqual({});
    expect(yaml).toMatch(/# NOTE: Found no frontend/);
  });

  it("drafts a Dockerfile backend (Spring Boot / Go) next to a Vite frontend", () => {
    pkg("frontend", { name: "web", dependencies: { react: "19" }, devDependencies: { vite: "6" } });
    write("backend/Dockerfile", "FROM eclipse-temurin:21-jre\nEXPOSE 8080\n");
    write("backend/pom.xml", "<project/>");
    write("backend/.env.example", "DATABASE_URL=\n");

    const { draft, yaml } = detect(root);
    const stack = parseStack(yaml);
    expect(stack.components.api).toMatchObject({ layer: "backend", runtime: "docker", path: "./backend", expectedStartSeconds: 15 });
    expect(stack.components.web).toMatchObject({ layer: "frontend", env: { VITE_API_URL: "${api.url}" } });
    expect(draft.notes.join("\n")).not.toMatch(/no entry file/);
  });

  it("drafts Next.js SSR with output: standalone or Dockerfile as a docker backend", () => {
    pkg(".", { name: "shop", dependencies: { next: "15", pg: "8" } });
    write("next.config.mjs", 'export default { output: "standalone" }');
    write("Dockerfile", "FROM node:22-alpine\n");

    const { draft, yaml } = detect(root);
    const stack = parseStack(yaml);
    expect(stack.components.api).toMatchObject({ layer: "backend", runtime: "docker", path: ".", env: { DATABASE_URL: "${db.url}" } });
    expect(stack.components.db).toMatchObject({ layer: "database", engine: "postgres" });
    expect(draft.notes).toEqual([]);
  });

  it("drafts Next.js with @opennextjs/cloudflare as a node-edge backend", () => {
    pkg(".", { name: "edge-next", dependencies: { next: "15", "@opennextjs/cloudflare": "1" } });
    write("next.config.mjs", "export default {}");

    const stack = parseStack(detect(root).yaml);
    expect(stack.components.api).toMatchObject({ layer: "backend", runtime: "node-edge", main: "./.open-next/worker.js" });
  });
});
