import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { parseStack } from "@freeweave/core";

/**
 * `freeweave detect`: read a repository and draft a stack.yaml. Deterministic: package
 * manifests, wrangler config, Prisma/Drizzle config and .env.example only. Every guess is
 * written down as a comment so a person (or an agent) can check it. Placement stays with
 * the planner; this only describes what the app is made of.
 */

export interface PackageInfo {
  /** Directory relative to the repo root, "." for the root. */
  dir: string;
  name?: string;
  deps: Set<string>;
  main?: string;
  /** Text of config files that matter, by file name. */
  files: Record<string, string>;
  /** Keys from .env.example / .env.sample. */
  envKeys: string[];
  /** A Python project (requirements.txt or pyproject.toml, no package.json); deps are normalised requirement names. */
  python?: boolean;
  /** A Dockerfile project with no package.json or Python manifest (e.g. Spring Boot, Go, Rust). */
  docker?: boolean;
}

type Guess = { comment: string };
export interface FrontendGuess extends Guess {
  layer: "frontend";
  dir: string;
  framework: string;
  dist?: string;
  spa: boolean;
  apiEnvKey: string;
}
export interface BackendGuess extends Guess {
  layer: "backend";
  dir: string;
  runtime: "node-edge" | "node" | "python" | "docker";
  /** Directory the provider builds in (Render's root directory, or Cloud Run build context). */
  path?: string;
  main?: string;
  /** Cold-start hint for heavier runtimes such as JVM/Spring Boot. */
  expectedStartSeconds?: number;
  dbEnvKey: string;
  /** Its wrangler config declares a queue consumer. */
  consumesQueue?: boolean;
  /** Its wrangler config declares a queue producer. */
  producesQueue?: boolean;
  mongoEnvKey: string;
  /** It uses the QStash SDK (@upstash/qstash, or qstash on PyPI). */
  usesQStash?: boolean;
  /** Its Redis client: "tcp" (ioredis, node-redis, redis-py) reads a redis(s):// URL, "rest" (Upstash SDK) a REST URL and token. */
  redisClient?: "tcp" | "rest";
  redisEnvKey: string;
  /** It depends on an OpenTelemetry SDK or OTLP exporter. */
  exportsOtlp?: boolean;
  /** It depends on a transactional email SDK (resend, @getbrevo/brevo, nodemailer, ...). */
  emailKind?: "resend" | "brevo" | "generic";
  emailApiKeyEnvKey?: string;
  emailFromEnvKey?: string;
}
export interface DatabaseGuess extends Guess {
  layer: "database";
  engine: "postgres" | "sqlite" | "mongodb" | "mysql" | "redis";
  /** Prisma reads the URL, which wants its own TLS parameter (`sslaccept`) for MySQL. */
  prisma?: boolean;
}
export interface StorageGuess extends Guess {
  layer: "storage";
}
export interface QueueGuess extends Guess {
  layer: "queue";
  /** The code uses QStash, so the queue belongs on Upstash. */
  qstash?: boolean;
}
export interface ObservabilityGuess extends Guess {
  layer: "observability";
}
export interface EmailGuess extends Guess {
  layer: "email";
  /** Pin to a provider when its own SDK is in the dependencies. */
  provider?: "resend" | "brevo";
}
export type ComponentGuess = FrontendGuess | BackendGuess | DatabaseGuess | StorageGuess | QueueGuess | ObservabilityGuess | EmailGuess;

export interface Draft {
  project: string;
  components: Record<string, ComponentGuess>;
  /** Things the draft could not express, for the reader to sort out. */
  notes: string[];
}

const has = (p: PackageInfo, ...names: string[]) => names.some((n) => p.deps.has(n));
const hasPrefix = (p: PackageInfo, prefix: string) => [...p.deps].some((d) => d.startsWith(prefix));

function frontendOf(p: PackageInfo, notes: string[]): FrontendGuess | null {
  const at = p.dir === "." ? "." : `./${p.dir}`;
  const dist = (d: string) => `${at}/${d}`.replace(/^\.\/\.\//, "./");
  if (has(p, "next")) {
    const config = Object.entries(p.files).find(([f]) => f.startsWith("next.config"))?.[1] ?? "";
    const exported = /output\s*:\s*["']export["']/.test(config);
    const standalone = /output\s*:\s*["']standalone["']/.test(config);
    const hasDocker = p.files["Dockerfile"] !== undefined;
    const openNext = has(p, "@opennextjs/cloudflare");
    // SSR Next.js with standalone/Dockerfile or OpenNext deploys as a backend instead of static export.
    if (!exported && (standalone || hasDocker || openNext)) return null;
    if (!exported) {
      notes.push(
        `${p.dir}: Next.js without \`output: "export"\` needs a server; FreeWeave frontends are static builds. ` +
          `Add \`output: "export"\` for static hosting, or add \`output: "standalone"\` + a Dockerfile (Cloud Run / Render) or \`@opennextjs/cloudflare\` for SSR.`,
      );
    }
    return { layer: "frontend", dir: p.dir, framework: "nextjs", dist: dist("out"), spa: false, apiEnvKey: pick(p.envKeys, /^NEXT_PUBLIC_.*API.*URL$/, "NEXT_PUBLIC_API_URL"), comment: `Next.js${exported ? " static export" : ""} in ${p.dir}` };
  }
  if (has(p, "astro")) return { layer: "frontend", dir: p.dir, framework: "astro", dist: dist("dist"), spa: false, apiEnvKey: pick(p.envKeys, /^PUBLIC_.*API.*URL$/, "PUBLIC_API_URL"), comment: `Astro in ${p.dir}` };
  if (has(p, "@sveltejs/kit")) {
    const staticAdapter = has(p, "@sveltejs/adapter-static");
    if (!staticAdapter) notes.push(`${p.dir}: SvelteKit needs @sveltejs/adapter-static for a static build.`);
    return { layer: "frontend", dir: p.dir, framework: "sveltekit", dist: dist("build"), spa: true, apiEnvKey: pick(p.envKeys, /^PUBLIC_.*API.*URL$/, "PUBLIC_API_URL"), comment: `SvelteKit in ${p.dir}` };
  }
  if (has(p, "nuxt")) return { layer: "frontend", dir: p.dir, framework: "nuxt", dist: dist(".output/public"), spa: false, apiEnvKey: pick(p.envKeys, /API.*URL$/, "NUXT_PUBLIC_API_URL"), comment: `Nuxt (nuxt generate) in ${p.dir}` };
  if (has(p, "react-scripts")) return { layer: "frontend", dir: p.dir, framework: "react", dist: dist("build"), spa: true, apiEnvKey: pick(p.envKeys, /^REACT_APP_.*API.*URL$/, "REACT_APP_API_URL"), comment: `Create React App in ${p.dir}` };
  if (has(p, "vite") || hasPrefix(p, "@vitejs/")) {
    const framework = has(p, "vue") ? "vue" : has(p, "svelte") ? "svelte" : has(p, "solid-js") ? "solid" : has(p, "react") ? "react" : "vite";
    return { layer: "frontend", dir: p.dir, framework, dist: dist("dist"), spa: true, apiEnvKey: pick(p.envKeys, /^VITE_.*API.*URL$/, "VITE_API_URL"), comment: `Vite (${framework}) in ${p.dir}` };
  }
  return null;
}

function wranglerMain(p: PackageInfo): string | undefined {
  const toml = p.files["wrangler.toml"];
  const fromToml = toml?.match(/^\s*main\s*=\s*["']([^"']+)["']/m)?.[1];
  const json = p.files["wrangler.jsonc"] ?? p.files["wrangler.json"];
  const fromJson = json?.match(/"main"\s*:\s*"([^"]+)"/)?.[1];
  return fromToml ?? fromJson;
}

const PY_FRAMEWORKS = ["fastapi", "flask", "django"];
const PY_ENTRY_FILES = ["main.py", "app.py", "app/main.py", "src/main.py", "server.py"];

function pythonBackendOf(p: PackageInfo): BackendGuess | null {
  const framework = PY_FRAMEWORKS.find((f) => p.deps.has(f));
  if (!framework) return null;
  const at = (f: string) => (p.dir === "." ? `./${f}` : `./${p.dir}/${f}`);
  // Django starts from <project>.wsgi, not a file; the others from their app module.
  const mainFile = framework === "django" ? undefined : PY_ENTRY_FILES.find((f) => p.files[`exists:${f}`] !== undefined);
  return {
    layer: "backend",
    dir: p.dir,
    runtime: "python",
    main: mainFile ? at(mainFile) : undefined,
    path: p.dir === "." ? undefined : `./${p.dir}`,
    dbEnvKey: pick(p.envKeys, /^(DATABASE|POSTGRES|PG|MYSQL|DB)_?URL$/, "DATABASE_URL"),
    mongoEnvKey: pick(p.envKeys, /^(MONGO(DB)?|DATABASE)_?UR[IL]$/, "MONGODB_URI"),
    redisEnvKey: pick(p.envKeys, /^(REDIS|CACHE|KV)_?URL$/, "REDIS_URL"),
    comment: `Python backend in ${p.dir} (${framework})`,
  };
}

function dockerBackendOf(p: PackageInfo): BackendGuess {
  const isJava = p.files["exists:pom.xml"] !== undefined || p.files["exists:build.gradle"] !== undefined || p.files["exists:build.gradle.kts"] !== undefined;
  const isGo = p.files["exists:go.mod"] !== undefined;
  const isRust = p.files["exists:Cargo.toml"] !== undefined;
  const hint = isJava ? "Java / Spring Boot Dockerfile" : isGo ? "Go Dockerfile" : isRust ? "Rust Dockerfile" : "Dockerfile";
  return {
    layer: "backend",
    dir: p.dir,
    runtime: "docker",
    path: p.dir === "." ? "." : `./${p.dir}`,
    ...(isJava ? { expectedStartSeconds: 15 } : {}),
    dbEnvKey: pick(p.envKeys, /^(DATABASE|POSTGRES|PG|MYSQL|DB)_?URL$/, "DATABASE_URL"),
    mongoEnvKey: pick(p.envKeys, /^(MONGO(DB)?|DATABASE)_?UR[IL]$/, "MONGODB_URI"),
    redisEnvKey: pick(p.envKeys, /^(REDIS|CACHE|KV)_?URL$/, "REDIS_URL"),
    comment: `Docker backend in ${p.dir} (${hint})`,
  };
}

function backendOf(p: PackageInfo): BackendGuess | null {
  if (p.docker) return dockerBackendOf(p);
  if (p.python) return pythonBackendOf(p);
  const at = (f: string) => (p.dir === "." ? `./${f.replace(/^\.\//, "")}` : `./${p.dir}/${f.replace(/^\.\//, "")}`);
  if (has(p, "next")) {
    const config = Object.entries(p.files).find(([f]) => f.startsWith("next.config"))?.[1] ?? "";
    const openNext = has(p, "@opennextjs/cloudflare");
    const standalone = /output\s*:\s*["']standalone["']/.test(config);
    const hasDocker = p.files["Dockerfile"] !== undefined;
    if (openNext) {
      const mainFile = wranglerMain(p) ?? ".open-next/worker.js";
      return {
        layer: "backend",
        dir: p.dir,
        runtime: "node-edge",
        main: at(mainFile),
        dbEnvKey: prismaEnv(p) ?? pick(p.envKeys, /^(DATABASE|POSTGRES|PG|MYSQL|DB)_?URL$/, "DATABASE_URL"),
        mongoEnvKey: prismaEnv(p) ?? pick(p.envKeys, /^(MONGO(DB)?|DATABASE)_?UR[IL]$/, "MONGODB_URI"),
        redisEnvKey: pick(p.envKeys, /^(REDIS|CACHE|KV)_?URL$/, "REDIS_URL"),
        comment: `Next.js SSR backend in ${p.dir} (@opennextjs/cloudflare)`,
      };
    }
    if (standalone || hasDocker) {
      return {
        layer: "backend",
        dir: p.dir,
        runtime: "docker",
        path: p.dir === "." ? "." : `./${p.dir}`,
        dbEnvKey: prismaEnv(p) ?? pick(p.envKeys, /^(DATABASE|POSTGRES|PG|MYSQL|DB)_?URL$/, "DATABASE_URL"),
        mongoEnvKey: prismaEnv(p) ?? pick(p.envKeys, /^(MONGO(DB)?|DATABASE)_?UR[IL]$/, "MONGODB_URI"),
        redisEnvKey: pick(p.envKeys, /^(REDIS|CACHE|KV)_?URL$/, "REDIS_URL"),
        comment: `Next.js SSR backend in ${p.dir} (${hasDocker ? "Dockerfile" : 'output: "standalone"'})`,
      };
    }
  }
  const wrangler = wranglerMain(p);
  const edge = wrangler !== undefined || has(p, "wrangler", "hono", "itty-router", "@cloudflare/workers-types");
  const node = has(p, "express", "fastify", "koa", "@nestjs/core", "@hapi/hapi");
  if (!edge && !node) return null;
  const mainFile = wrangler ?? p.main ?? ["src/index.ts", "src/index.js", "index.ts", "index.js"].find((f) => p.files[`exists:${f}`] !== undefined);
  const runtime = edge && !(node && !wrangler) ? "node-edge" : "node";
  const why = wrangler ? "wrangler config" : edge ? [...p.deps].filter((d) => ["hono", "itty-router", "wrangler"].includes(d)).join(", ") : [...p.deps].filter((d) => ["express", "fastify", "koa", "@nestjs/core", "@hapi/hapi"].includes(d)).join(", ");
  return {
    layer: "backend",
    dir: p.dir,
    runtime,
    main: mainFile ? at(mainFile) : undefined,
    dbEnvKey: prismaEnv(p) ?? pick(p.envKeys, /^(DATABASE|POSTGRES|PG|MYSQL|DB)_?URL$/, "DATABASE_URL"),
    mongoEnvKey: prismaEnv(p) ?? pick(p.envKeys, /^(MONGO(DB)?|DATABASE)_?UR[IL]$/, "MONGODB_URI"),
    redisEnvKey: pick(p.envKeys, /^(REDIS|CACHE|KV)_?URL$/, "REDIS_URL"),
    comment: `${runtime === "node-edge" ? "edge" : "Node"} backend in ${p.dir} (${why})`,
  };
}

function databaseOf(p: PackageInfo, notes: string[]): DatabaseGuess | null {
  const prisma = p.files["schema.prisma"]?.match(/datasource\s+\w+\s*\{[^}]*provider\s*=\s*"(\w+)"/s)?.[1];
  const drizzle = Object.entries(p.files).find(([f]) => f.startsWith("drizzle.config"))?.[1]?.match(/dialect\s*:\s*["'](\w+)["']/)?.[1];
  const wranglerD1 = /d1_databases/.test(p.files["wrangler.toml"] ?? "") || /d1_databases/.test(p.files["wrangler.jsonc"] ?? p.files["wrangler.json"] ?? "");
  const declared = prisma ?? drizzle;
  const MYSQL = ["mysql2", "mysql", "pymysql", "mysqlclient", "aiomysql", "mysql-connector-python"];
  if (declared === "mysql" || has(p, ...MYSQL)) {
    return {
      layer: "database",
      engine: "mysql",
      ...(prisma === "mysql" ? { prisma: true } : {}),
      comment: `MySQL (${declared ? `${prisma ? "Prisma" : "Drizzle"} mysql` : [...p.deps].filter((d) => MYSQL.includes(d)).join(", ")} in ${p.dir})`,
    };
  }
  const PG = ["pg", "postgres", "@neondatabase/serverless", "@vercel/postgres", "psycopg", "psycopg2", "psycopg2-binary", "asyncpg"];
  const MONGO = ["mongodb", "mongoose", "pymongo", "motor", "beanie", "mongoengine"];
  if (declared === "postgresql" || declared === "postgres" || has(p, ...PG)) {
    return { layer: "database", engine: "postgres", comment: `Postgres (${declared ? `${prisma ? "Prisma" : "Drizzle"} ${declared}` : [...p.deps].filter((d) => PG.includes(d)).join(", ")} in ${p.dir})` };
  }
  if (declared === "mongodb" || has(p, ...MONGO)) {
    return { layer: "database", engine: "mongodb", comment: `MongoDB (${declared ? "Prisma mongodb" : [...p.deps].filter((d) => MONGO.includes(d)).join(", ")} in ${p.dir})` };
  }
  if (declared === "sqlite" || wranglerD1 || has(p, "better-sqlite3", "@libsql/client")) {
    return { layer: "database", engine: "sqlite", comment: `SQLite (${wranglerD1 ? "D1 in wrangler config" : declared ? `${prisma ? "Prisma" : "Drizzle"} sqlite` : "sqlite driver"} in ${p.dir})` };
  }
  return null;
}

/** Redis clients, npm and PyPI. A cache next to the main database, so it is its own component. */
const REDIS_TCP = ["ioredis", "redis"];
const REDIS_REST = ["@upstash/redis", "upstash-redis"];

function cacheOf(p: PackageInfo): { guess: DatabaseGuess; client: "tcp" | "rest" } | null {
  const rest = REDIS_REST.find((d) => p.deps.has(d));
  const tcp = REDIS_TCP.find((d) => p.deps.has(d));
  const dep = rest ?? tcp;
  if (!dep) return null;
  return { guess: { layer: "database", engine: "redis", comment: `Redis (${dep} in ${p.dir})` }, client: rest ? "rest" : "tcp" };
}

function storageOf(p: PackageInfo): StorageGuess | null {
  const r2 = /r2_buckets/.test(p.files["wrangler.toml"] ?? "") || /r2_buckets/.test(p.files["wrangler.jsonc"] ?? p.files["wrangler.json"] ?? "");
  if (r2 || has(p, "@aws-sdk/client-s3")) return { layer: "storage", comment: `object storage (${r2 ? "R2 in wrangler config" : "@aws-sdk/client-s3"} in ${p.dir})` };
  return null;
}

/** Queues in wrangler config: `[[queues.producers]]` / `[[queues.consumers]]`, or `"queues": { … }` in JSON. */
function queuesOf(p: PackageInfo): { producer: boolean; consumer: boolean } {
  const toml = p.files["wrangler.toml"] ?? "";
  const json = p.files["wrangler.jsonc"] ?? p.files["wrangler.json"] ?? "";
  const jsonQueues = /"queues"\s*:/.test(json);
  return {
    producer: /\[\[\s*queues\.producers\s*\]\]/.test(toml) || (jsonQueues && /"producers"\s*:/.test(json)),
    consumer: /\[\[\s*queues\.consumers\s*\]\]/.test(toml) || (jsonQueues && /"consumers"\s*:/.test(json)),
  };
}

/** An OpenTelemetry SDK or OTLP exporter among the dependencies (npm or Python), by name. */
function otlpOf(p: PackageInfo): string | undefined {
  return [...p.deps].find(
    (d) =>
      d === "@opentelemetry/sdk-node" ||
      d === "@vercel/otel" ||
      (d.startsWith("@opentelemetry/exporter-") && d.includes("otlp")) ||
      // Python: opentelemetry-exporter-otlp(-proto-http|-grpc), or the distro that pulls it in.
      d.startsWith("opentelemetry-exporter-otlp") ||
      d === "opentelemetry-distro",
  );
}

const BREVO_DEPS = ["@getbrevo/brevo", "sib-api-v3-sdk", "brevo-python"];
const GENERIC_MAIL_DEPS = ["nodemailer", "fastapi-mail", "django-anymail"];

/** Transactional email SDK among the dependencies (npm or Python). */
function emailOf(p: PackageInfo): { kind: "resend" | "brevo" | "generic"; dep: string } | null {
  if (p.deps.has("resend")) return { kind: "resend", dep: "resend" };
  const brevo = BREVO_DEPS.find((d) => p.deps.has(d));
  if (brevo) return { kind: "brevo", dep: brevo };
  const generic = GENERIC_MAIL_DEPS.find((d) => p.deps.has(d));
  if (generic) return { kind: "generic", dep: generic };
  return null;
}

/** The env name a Prisma datasource reads its URL from (`url = env("NAME")`). */
function prismaEnv(p: PackageInfo): string | undefined {
  return p.files["schema.prisma"]?.match(/datasource\s+\w+\s*\{[^}]*url\s*=\s*env\(\s*"(\w+)"\s*\)/s)?.[1];
}

function pick(keys: readonly string[], pattern: RegExp, fallback: string): string {
  return keys.find((k) => pattern.test(k)) ?? fallback;
}

const slug = (s: string) => s.toLowerCase().replace(/^@[^/]+\//, "").replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "app";

/** Pure part: turn what was read into a draft. */
export function draftFromPackages(packages: readonly PackageInfo[], fallbackName: string): Draft {
  const notes: string[] = [];
  const fronts: FrontendGuess[] = [];
  const backs: BackendGuess[] = [];
  let db: DatabaseGuess | null = null;
  let storage: StorageGuess | null = null;
  let queue: QueueGuess | null = null;
  let obs: ObservabilityGuess | null = null;
  let mail: EmailGuess | null = null;
  let cache: DatabaseGuess | null = null;
  // A root package.json that only holds workspaces is not an app (a root Python or Docker project is).
  const apps = packages.length > 1 ? packages.filter((p) => p.dir !== "." || p.python || p.docker) : packages;
  for (const p of apps) {
    const f = frontendOf(p, notes);
    if (f) fronts.push(f);
    else {
      const b = backendOf(p);
      if (b) backs.push(b);
      const qs = queuesOf(p);
      if (b && qs.consumer) b.consumesQueue = true;
      if (b && qs.producer) b.producesQueue = true;
      if (qs.producer || qs.consumer) queue ??= { layer: "queue", comment: `message queue (Queues in wrangler config in ${p.dir})` };
      const qstashSdk = ["@upstash/qstash", "qstash"].find((d) => p.deps.has(d));
      if (b && qstashSdk) b.usesQStash = true;
      if (qstashSdk) queue ??= { layer: "queue", qstash: true, comment: `QStash message queue (${qstashSdk} in ${p.dir})` };
      const otel = otlpOf(p);
      if (b && otel) b.exportsOtlp = true;
      if (otel) obs ??= { layer: "observability", comment: `logs, metrics and traces over OTLP (${otel} in ${p.dir})` };
      const em = emailOf(p);
      if (em) {
        if (b) {
          b.emailKind = em.kind;
          b.emailApiKeyEnvKey =
            em.kind === "resend"
              ? pick(p.envKeys, /^(RESEND|MAIL|EMAIL)_API_KEY$/, "RESEND_API_KEY")
              : em.kind === "brevo"
                ? pick(p.envKeys, /^(BREVO|MAIL|EMAIL)_API_KEY$/, "BREVO_API_KEY")
                : pick(p.envKeys, /^(MAIL|EMAIL|RESEND|BREVO)_API_KEY$/, "MAIL_API_KEY");
          b.emailFromEnvKey = pick(p.envKeys, /^(MAIL|EMAIL|RESEND|BREVO)_FROM(_ADDRESS)?$/, "MAIL_FROM");
        }
        mail ??= {
          layer: "email",
          ...(em.kind === "resend" || em.kind === "brevo" ? { provider: em.kind } : {}),
          comment: `transactional email (${em.dep} in ${p.dir})`,
        };
        if (em.dep === "nodemailer") {
          notes.push(
            `${p.dir}: free container hosts like Render block outbound SMTP ports; send via the email provider's HTTPS API using \${mail.apiKey} and \${mail.apiUrl} (or use resend / @getbrevo/brevo).`,
          );
        }
      }
    }
    const redis = cacheOf(p);
    if (redis) {
      cache ??= redis.guess;
      const b = backs.find((x) => x.dir === p.dir);
      if (b) b.redisClient = redis.client;
    }
    db ??= databaseOf(p, notes);
    storage ??= storageOf(p);
  }

  const components: Record<string, ComponentGuess> = {};
  const name = (base: string, list: readonly { dir: string }[], item: { dir: string }) =>
    list.length === 1 ? base : slug(basename(item.dir === "." ? base : item.dir));
  for (const b of backs) components[name("api", backs, b)] = b;
  for (const f of fronts) components[name("web", fronts, f)] = f;
  if (db) components.db = db;
  if (cache) components.cache = cache;
  if (storage) components.files = storage;
  if (queue) components.jobs = queue;
  if (obs) components.obs = obs;
  if (mail) components.mail = mail;
  if (Object.keys(components).length === 0) notes.push("Found no frontend, backend, database, storage, queue, email or telemetry. Fill in components by hand.");
  if (backs.length > 1 && fronts.length > 0) notes.push("Several backends: each frontend was wired to the first one. Check the API_URL lines.");
  if (backs.some((b) => !b.main && b.runtime !== "python" && b.runtime !== "docker")) notes.push("Some backends have no entry file; set `main:` before `freeweave up`.");
  if (backs.some((b) => b.runtime === "node-edge" && b.redisClient === "tcp")) {
    notes.push("A Worker can't open Redis TCP connections (ioredis, redis): use @upstash/redis there, then wire UPSTASH_REDIS_REST_URL and _TOKEN from ${cache.url} and ${cache.token}.");
  }
  if (backs.some((b) => b.runtime === "python")) notes.push("Python backends deploy on Render, which builds from Git: set `repo:` on them. A Django app also needs `start:` unless it lists gunicorn.");

  const root = packages.find((p) => p.dir === ".");
  return { project: slug(root?.name ?? fallbackName), components, notes };
}

const q = (s: string) => (/^[\w./-]+$/.test(s) ? s : JSON.stringify(s));

/** stack.yaml text for a draft, with the reasoning as comments. */
export function renderDraft(d: Draft): string {
  const lines = [
    "# Drafted by `freeweave detect`. Every component says why it was guessed; check them,",
    "# then run `freeweave plan` to see where each part would go.",
  ];
  for (const n of d.notes) lines.push(`# NOTE: ${n}`);
  lines.push(
    `project: ${q(d.project)}`,
    "usage: personal  # commercial excludes non-commercial free plans (e.g. Vercel Hobby): set it if this earns money",
    "regionHint: ap-northeast  # where most users are",
    "",
    "components:",
  );
  const names = Object.keys(d.components);
  const firstApi = names.find((n) => d.components[n]!.layer === "backend");
  for (const [name, c] of Object.entries(d.components)) {
    lines.push(`  ${name}:  # ${c.comment}`);
    lines.push(`    layer: ${c.layer}`);
    if (c.layer === "frontend") {
      lines.push(`    framework: ${c.framework}`);
      if (c.dist) lines.push(`    dist: ${q(c.dist)}  # the static build folder`);
      if (c.spa) lines.push("    spa: true");
      if (firstApi) lines.push("    env:", `      ${c.apiEnvKey}: \${${firstApi}.url}`);
    } else if (c.layer === "backend") {
      lines.push(`    runtime: ${c.runtime}`);
      if (c.main) lines.push(`    main: ${q(c.main)}`);
      if (c.runtime === "python") {
        if (c.path) lines.push(`    path: ${q(c.path)}  # Render builds and starts it in this directory`);
        lines.push("    # repo: https://github.com/you/app  # Render builds Python from Git: set this before `freeweave up`");
      }
      if (c.runtime === "docker") {
        if (c.path) lines.push(`    path: ${q(c.path)}  # build context containing Dockerfile (Cloud Run builds locally; Render also needs repo:)`);
        if (c.expectedStartSeconds) lines.push(`    expectedStartSeconds: ${c.expectedStartSeconds}`);
      }
      if (c.consumesQueue && d.components.jobs) lines.push("    consumes: [jobs]  # its queue() handler receives the messages");
      const dbc = d.components.db;
      const env: string[] = [];
      if (dbc && dbc.layer === "database" && dbc.engine === "postgres") env.push(`      ${c.dbEnvKey}: \${db.url}`);
      if (dbc && dbc.layer === "database" && dbc.engine === "mongodb") env.push(`      ${c.mongoEnvKey}: \${db.url}`);
      if (dbc && dbc.layer === "database" && dbc.engine === "mysql") {
        if (dbc.prisma) env.push(`      ${c.dbEnvKey}: \${db.prismaUrl}  # TLS is required (sslaccept=strict)`);
        else if (c.runtime === "python") env.push(`      ${c.dbEnvKey}: \${db.url}  # TLS is required; SQLAlchemy wants mysql+pymysql:// and ssl in connect_args`);
        else env.push(`      ${c.dbEnvKey}: \${db.url}  # TLS is required (mysql2 reads ssl from the URL)`);
      }
      if (c.redisClient === "tcp" && d.components.cache) env.push(`      ${c.redisEnvKey}: \${cache.redisUrl}  # rediss:// (TLS), password included`);
      if (c.redisClient === "rest" && d.components.cache) env.push("      UPSTASH_REDIS_REST_URL: ${cache.url}", "      UPSTASH_REDIS_REST_TOKEN: ${cache.token}");
      if (c.producesQueue && d.components.jobs) env.push("      JOBS_QUEUE: ${jobs.name}  # referencing the queue also binds it as env.JOBS on Cloudflare");
      if (c.usesQStash && d.components.jobs) {
        env.push(
          "      QSTASH_URL: ${jobs.url}",
          "      QSTASH_TOKEN: ${jobs.token}",
          "      QSTASH_CURRENT_SIGNING_KEY: ${jobs.currentSigningKey}  # to verify deliveries",
          "      QSTASH_NEXT_SIGNING_KEY: ${jobs.nextSigningKey}",
        );
      }
      if (c.exportsOtlp && d.components.obs) env.push("      OTEL_EXPORTER_OTLP_ENDPOINT: ${obs.otlpUrl}", "      OTEL_EXPORTER_OTLP_HEADERS: ${obs.otlpHeaders}");
      if (c.emailKind && d.components.mail) {
        env.push(`      ${c.emailApiKeyEnvKey ?? "MAIL_API_KEY"}: \${mail.apiKey}`, `      ${c.emailFromEnvKey ?? "MAIL_FROM"}: \${mail.from}`);
      }
      if (env.length > 0) lines.push("    env:", ...env);
      if (dbc && dbc.layer === "database" && dbc.engine === "sqlite") lines.push("    # D1 is bound as env.DB on Cloudflare; no URL needed");
    } else if (c.layer === "database") {
      lines.push(`    engine: ${c.engine}`, `    expectedSizeMB: ${c.engine === "redis" ? 10 : 100}  # a guess: set what you expect after a few months`);
    } else if (c.layer === "queue" && c.qstash) {
      lines.push("    pin: upstash  # QStash", "    expectedMessagesPerDay: 100  # a guess: the free plan allows 1,000 deliveries a day, retries included");
    } else if (c.layer === "queue") {
      lines.push("    expectedMessagesPerDay: 1000  # a guess: each message is about 3 queue operations");
    } else if (c.layer === "observability") {
      lines.push("    expectedLogsGBPerMonth: 1  # a guess", "    expectedTracesGBPerMonth: 1  # a guess", "    expectedActiveSeries: 1000  # a guess: distinct metric name + label combinations");
    } else if (c.layer === "email") {
      if (c.provider) lines.push(`    pin: ${c.provider}`);
      lines.push("    # domain: mail.example.com  # optional sender domain: `up` prints the SPF/DKIM records to add");
      lines.push("    expectedEmailsPerDay: 50  # a guess");
    } else {
      lines.push("    expectedSizeGB: 1  # a guess");
    }
  }
  lines.push("", "policy:", "  warnAt: 0.8", "  autoRelocate: none", "");
  return lines.join("\n");
}

const SKIP = new Set(["node_modules", ".git", "dist", "build", ".next", "out", ".turbo", ".freeweave", "coverage"]);
const CONFIG_FILES = ["wrangler.toml", "wrangler.jsonc", "wrangler.json", "next.config.js", "next.config.mjs", "next.config.ts", "drizzle.config.ts", "drizzle.config.js"];
const ENTRY_FILES = ["src/index.ts", "src/index.js", "index.ts", "index.js"];

/** A regular file under 256 KB, read through one descriptor (no check-then-read race), or null. */
function readSmallFile(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    return st.isFile() && st.size < 256_000 ? readFileSync(fd, "utf8") : null;
  } finally {
    closeSync(fd);
  }
}

/** Requirement names from requirements.txt or pyproject.toml, lower-case with `_`/`.` as `-` (extras dropped). */
function pythonDeps(text: string): Set<string> {
  const names = new Set<string>();
  const matches = [...text.matchAll(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/gm), ...text.matchAll(/["']([A-Za-z0-9][A-Za-z0-9._-]*)/g)];
  for (const m of matches) names.add(m[1]!.toLowerCase().replace(/[._]/g, "-"));
  return names;
}

function envKeysIn(abs: string): string[] {
  const keys: string[] = [];
  for (const e of [".env.example", ".env.sample", ".dev.vars.example"]) {
    for (const m of (readSmallFile(join(abs, e)) ?? "").matchAll(/^\s*([A-Z][A-Z0-9_]*)\s*=/gm)) keys.push(m[1]!);
  }
  return keys;
}

/** A directory with requirements.txt or pyproject.toml and no package.json. */
function readPythonProject(root: string, dir: string): PackageInfo | null {
  const abs = join(root, dir);
  const requirements = readSmallFile(join(abs, "requirements.txt"));
  const pyproject = readSmallFile(join(abs, "pyproject.toml"));
  if (requirements === null && pyproject === null) return null;
  const files: Record<string, string> = {};
  for (const e of [...PY_ENTRY_FILES, "manage.py"]) if (existsSync(join(abs, e))) files[`exists:${e}`] = "";
  return {
    dir,
    name: pyproject?.match(/^\s*name\s*=\s*["']([^"'\n]+)["']/m)?.[1],
    deps: pythonDeps(`${requirements ?? ""}\n${pyproject ?? ""}`),
    files,
    envKeys: envKeysIn(abs),
    python: true,
  };
}

/** A directory with a Dockerfile and no package.json or Python manifest (e.g. Spring Boot, Go, Rust). */
function readDockerProject(root: string, dir: string): PackageInfo | null {
  const abs = join(root, dir);
  const dockerfile = readSmallFile(join(abs, "Dockerfile"));
  if (dockerfile === null) return null;
  const files: Record<string, string> = { Dockerfile: dockerfile };
  for (const marker of ["pom.xml", "build.gradle", "build.gradle.kts", "go.mod", "Cargo.toml"]) {
    if (existsSync(join(abs, marker))) files[`exists:${marker}`] = "";
  }
  return {
    dir,
    deps: new Set(),
    files,
    envKeys: envKeysIn(abs),
    docker: true,
  };
}

function readPackage(root: string, dir: string): PackageInfo | null {
  const abs = join(root, dir);
  const manifest = readSmallFile(join(abs, "package.json"));
  if (manifest === null) return readPythonProject(root, dir) ?? readDockerProject(root, dir);
  let pkg: { name?: string; main?: string; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  try {
    pkg = JSON.parse(manifest);
  } catch {
    return null;
  }
  const files: Record<string, string> = {};
  const read = (rel: string, as = basename(rel)) => {
    const text = readSmallFile(join(abs, rel));
    if (text !== null) files[as] = text;
  };
  for (const c of CONFIG_FILES) read(c);
  read("Dockerfile");
  read("prisma/schema.prisma");
  read("schema.prisma");
  for (const e of ENTRY_FILES) if (existsSync(join(abs, e))) files[`exists:${e}`] = "";
  const envKeys = envKeysIn(abs);
  return {
    dir,
    name: pkg.name,
    main: pkg.main,
    deps: new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]),
    files,
    envKeys,
  };
}

/** The root package and every package.json (or Python project) up to two levels below it (apps/web, packages/api, server, ...). */
export function scanRepo(root: string): PackageInfo[] {
  const out: PackageInfo[] = [];
  const rootPkg = readPackage(root, ".");
  if (rootPkg) out.push(rootPkg);
  const walk = (dir: string, depth: number) => {
    if (depth > 2) return;
    let entries: string[];
    try {
      entries = readdirSync(join(root, dir));
    } catch {
      return;
    }
    for (const e of entries.sort()) {
      if (SKIP.has(e) || e.startsWith(".")) continue;
      const rel = dir === "." ? e : `${dir}/${e}`;
      let isDir = false;
      try {
        isDir = statSync(join(root, rel)).isDirectory();
      } catch {
        continue;
      }
      if (!isDir) continue;
      const p = readPackage(root, rel);
      if (p) out.push(p);
      walk(rel, depth + 1);
    }
  };
  walk(".", 1);
  return out;
}

/** Draft for a repository on disk. The result always parses as a stack.yaml, or there were no components. */
export function detect(root: string): { draft: Draft; yaml: string } {
  const draft = draftFromPackages(scanRepo(root), basename(root));
  const yaml = renderDraft(draft);
  if (Object.keys(draft.components).length > 0) parseStack(yaml); // a bug here should fail loudly, not write a broken file
  return { draft, yaml };
}
