import { parse } from "yaml";
import { z } from "zod";

const envSchema = z.record(z.string(), z.string()).default({});

/** Environment name for `--env <name>` and `environments:` in stack.yaml. */
export const ENV_NAME = /^[a-z0-9][a-z0-9-]{0,23}$/;

/** Normalize `--env`: undefined / "" / "default" → undefined (default state.json); otherwise validate [a-z0-9-]. */
export function normalizeEnv(env?: string): string | undefined {
  if (env === undefined) return undefined;
  const clean = env.trim().toLowerCase();
  if (!clean || clean === "default") return undefined;
  if (!ENV_NAME.test(clean)) {
    throw new Error(`Invalid environment name "${env}": use lower-case letters, digits and - (1–24 chars, e.g. dev, staging, prod)`);
  }
  return clean;
}

const environmentOverrideSchema = z.object({
  usage: z.enum(["personal", "commercial"]).optional(),
  regionHint: z.string().optional(),
  mesh: z.object({ mode: z.enum(["report", "enforce"]).optional() }).optional(),
  components: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
});

/**
 * A custom domain you own, e.g. api.example.com: a hostname only (no https://, port, path or wildcard).
 * `up` attaches it and prints the DNS records to add; the component gets a `domainUrl` output.
 */
const domainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
    "a hostname such as app.example.com (no https://, path or trailing dot)",
  )
  .optional();

const componentSchema = z.discriminatedUnion("layer", [
  z.object({
    layer: z.literal("frontend"),
    framework: z.string().optional(),
    path: z.string().optional(),
    /** Static build output to upload, relative to stack.yaml (e.g. ./apps/web/dist). */
    dist: z.string().optional(),
    /** Serve index.html for unknown paths (client-side routing). */
    spa: z.boolean().default(false),
    /**
     * Path prefix → URL to forward it to, e.g. "/api": "${api.url}". The browser then talks to one origin,
     * so the backend's cookies are first-party (Safari blocks cross-site ones) and no CORS is needed.
     * The path is forwarded unchanged: /api/me → ${api.url}/api/me.
     */
    proxy: z
      .record(
        z
          .string()
          .regex(/^\/[A-Za-z0-9._~\-/]*[A-Za-z0-9._~-]$/, "a path prefix such as /api")
          .refine((p) => !p.startsWith("/__freeweave"), "/__freeweave is reserved"),
        z.string(),
      )
      .default({}),
    domain: domainSchema,
    env: envSchema,
    pin: z.string().optional(),
    expectedUsage: z.record(z.string(), z.number()).optional(),
  }),
  z.object({
    layer: z.literal("backend"),
    runtime: z.string().default("node"),
    path: z.string().optional(),
    /** Entry module, relative to stack.yaml: TS or JS source (bundled during up) or a built file. */
    main: z.string().optional(),
    /** Bundle `main` and its imports with esbuild before uploading. false = upload the file as it is. */
    bundle: z.boolean().default(true),
    /**
     * When bundling a Cloudflare Worker (`bundle: true`) that participates in the mesh (internal receiver
     * or caller), automatically wrap its entrypoint to verify incoming X-FreeWeave-Mesh headers and sign
     * outgoing peer fetches (default true). Set false to handle mesh verification/signing manually in code.
     */
    meshWrap: z.boolean().optional(),
    /** On Cloudflare, reach an outside Postgres through Hyperdrive (pooled, bound as env.<DB>). */
    hyperdrive: z.boolean().default(true),
    /**
     * runtime: docker — built by the provider from a Git repository it can read, not uploaded:
     * repo (https URL, no branch), branch (default: the repo's default) and dockerfile (relative to
     * `path`, default ./Dockerfile). `path` is the directory inside the repo to build from.
     */
    repo: z.string().url().optional(),
    branch: z.string().optional(),
    dockerfile: z.string().optional(),
    /**
     * Prebuilt container image (e.g. nginx:latest, ghcr.io/org/app:1.0) with `runtime: docker`.
     * Deployed directly by providers that run container images (Cloud Run, Render) without building a Dockerfile.
     */
    image: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,255}$/, "a container image reference such as nginx:latest or ghcr.io/org/app:1.0")
      .refine((v) => !v.includes("..") && !v.includes("//"), "a container image reference without .. or //")
      .optional(),
    /**
     * runtime: node or python on a provider that builds from `repo` (Render): the build and start
     * commands, run in `path`. Omitted, they come from package.json (`build` and `start` scripts) and the
     * lockfile, or for Python from requirements.txt / pyproject.toml and the framework (FastAPI, Flask, Django).
     */
    build: z.string().optional(),
    start: z.string().optional(),
    /**
     * Queue components this backend consumes: the provider invokes it with batches of their messages
     * (on Cloudflare, the Worker's `queue()` handler). A consumer runs on the queue's provider.
     */
    consumes: z.array(z.string()).default([]),
    /**
     * Durable Object classes the Worker exports (Cloudflare, SQLite-backed): each is bound as env.<binding>.
     * A class is created on its first deploy and never deleted by `up`, only by `down`.
     */
    durableObjects: z
      .array(
        z.object({
          binding: z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/, "a JavaScript name such as CHAT_ROOM"),
          className: z.string().regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/, "the exported class name, such as ChatRoom"),
        }),
      )
      .default([])
      .refine((d) => new Set(d.map((o) => o.binding)).size === d.length, "each binding name only once")
      .refine((d) => new Set(d.map((o) => o.className)).size === d.length, "each class only once"),
    /**
     * internal: only components wired to this backend in stack.yaml may call it; every call is signed
     * and checked (see docs/guide/mesh.md). public (default): anyone may.
     */
    ingress: z.enum(["public", "internal"]).default("public"),
    /** With ingress: internal, paths still open to anyone: exact, or a prefix ending in "/*" (health checks, webhooks). */
    publicPaths: z.array(z.string().regex(/^\/[^?#]*$/, "a path such as /health or /webhooks/*")).default([]),
    /**
     * HTTP calls the provider makes on a schedule, for jobs that ran in-process (`@Scheduled`, node-cron) and
     * stop running once the backend scales to zero. Only providers with a scheduler take them (on Cloud Run,
     * Cloud Scheduler jobs). `headers` may use `${env.NAME}`, passed as a secret; not `${component.output}`.
     */
    schedules: z
      .array(
        z.object({
          /** Unix cron, five fields: "*\/5 * * * *". */
          cron: z.string().regex(/^\S+(\s+\S+){4}$/, "a five-field cron expression such as */5 * * * *"),
          path: z.string().regex(/^\/[^#\s]*$/, "a path such as /internal/scheduled/tick"),
          method: z.enum(["GET", "POST"]).default("POST"),
          /** IANA time zone the cron is read in, e.g. Asia/Seoul. */
          timeZone: z.string().default("Etc/UTC"),
          headers: z.record(z.string(), z.string()).default({}),
          /** How long one call runs, in seconds: `plan` estimates what the wake-ups cost from it (default 1). */
          expectedSeconds: z.number().positive().optional(),
        }),
      )
      .default([]),
    /**
     * How long the app takes to start, in seconds (Spring Boot often 10–60). On a provider that scales to zero,
     * every cold start includes it; `plan` uses it for the cold-start warning and wake-up cost (default 10).
     */
    expectedStartSeconds: z.number().nonnegative().optional(),
    domain: domainSchema,
    env: envSchema,
    pin: z.string().optional(),
    expectedUsage: z.record(z.string(), z.number()).optional(),
  }),
  z.object({
    layer: z.literal("database"),
    engine: z.string(),
    expectedSizeMB: z.number().nonnegative().default(0),
    env: envSchema,
    pin: z.string().optional(),
    expectedUsage: z.record(z.string(), z.number()).optional(),
  }),
  z.object({
    layer: z.literal("storage"),
    expectedSizeGB: z.number().nonnegative().default(0),
    env: envSchema,
    pin: z.string().optional(),
    expectedUsage: z.record(z.string(), z.number()).optional(),
  }),
  z.object({
    /** A message queue. Producers reference it in env (or get a native binding); a backend `consumes` it. */
    layer: z.literal("queue"),
    /** Messages sent a day. Each one costs about three operations: write, read, delete (`queueOps`). */
    expectedMessagesPerDay: z.number().nonnegative().default(0),
    env: envSchema,
    pin: z.string().optional(),
    expectedUsage: z.record(z.string(), z.number()).optional(),
  }),
  z.object({
    /**
     * Logs, metrics and traces for the other components: an OTLP endpoint they export to. Components
     * reference its outputs in env (`OTEL_EXPORTER_OTLP_ENDPOINT: ${obs.otlpUrl}`).
     */
    layer: z.literal("observability"),
    /** Log volume ingested a month, in GB (`logsGB`). */
    expectedLogsGBPerMonth: z.number().nonnegative().default(0),
    /** Trace volume ingested a month, in GB (`tracesGB`). */
    expectedTracesGBPerMonth: z.number().nonnegative().default(0),
    /** Distinct metric series active at once (`activeSeries`). */
    expectedActiveSeries: z.number().nonnegative().default(0),
    env: envSchema,
    pin: z.string().optional(),
    expectedUsage: z.record(z.string(), z.number()).optional(),
  }),
  z.object({
    /**
     * Transactional email over HTTP API (Resend, Brevo): bypasses outbound SMTP port blocks on free
     * container hosts. Downstream backends wire `${mail.apiKey}` (secret) and `${mail.from}`.
     */
    layer: z.literal("email"),
    /** Optional sender domain (e.g. mail.example.com). `up` attaches it and prints SPF/DKIM/DMARC records. */
    domain: domainSchema,
    /** Optional default From address, e.g. noreply@mail.example.com or "Acme <hello@mail.example.com>". */
    from: z.string().trim().min(1).optional(),
    /** Expected emails sent a day (`emailsPerDay`, and 30× for `emailsPerMonth` when monthly is omitted). */
    expectedEmailsPerDay: z.number().nonnegative().default(0),
    /** Expected emails sent a month (`emailsPerMonth`). */
    expectedEmailsPerMonth: z.number().nonnegative().default(0),
    env: envSchema,
    pin: z.string().optional(),
    expectedUsage: z.record(z.string(), z.number()).optional(),
  }),
]);

export const stackSchema = z.object({
  project: z.string().min(1),
  usage: z.enum(["personal", "commercial"]),
  regionHint: z.string().optional(),
  components: z
    .record(z.string(), componentSchema)
    .refine((c) => Object.keys(c).length > 0, {
      message: "at least one component is required",
    })
    .superRefine((components, ctx) => {
      const seen = new Map<string, string>();
      for (const [name, spec] of Object.entries(components)) {
        // Component names are looked up as plain-object keys everywhere: "constructor" would collide with Object.prototype.
        if (name in Object.prototype) ctx.addIssue({ code: "custom", path: [name], message: `"${name}" is a reserved name: pick another component name` });
        if (spec.layer === "backend" && spec.image && spec.runtime !== "docker") {
          ctx.addIssue({ code: "custom", path: [name, "image"], message: "image requires runtime: docker" });
        }
        const domain = "domain" in spec ? spec.domain : undefined;
        if (!domain) continue;
        // Web hosts (A/CNAME) and email senders (SPF/DKIM/DMARC TXT/MX) can share the same domain.
        const scope = spec.layer === "email" ? `email:${domain}` : `web:${domain}`;
        const other = seen.get(scope);
        if (other) ctx.addIssue({ code: "custom", path: [name, "domain"], message: `${domain} is already the domain of ${other}` });
        else seen.set(scope, name);
      }
    }),
  /** Private wiring between components (docs/guide/mesh.md). */
  mesh: z
    .object({
      /** report: unsigned calls to internal backends are logged and let through. enforce: answered 401. */
      mode: z.enum(["report", "enforce"]).default("report"),
    })
    .prefault({}),
  policy: z
    .object({
      warnAt: z.number().gt(0).lte(1).default(0.8),
      autoRelocate: z.enum(["none", "stateless"]).default("none"),
      weights: z
        .object({
          headroom: z.number().nonnegative().default(0.4),
          latency: z.number().nonnegative().default(0.25),
          colocation: z.number().nonnegative().default(0.25),
          reliability: z.number().nonnegative().default(0.1),
        })
        .prefault({}),
    })
    .prefault({}),
  /** Per-environment overrides selected with `--env <name>` (e.g. staging, prod). */
  environments: z
    .record(
      z
        .string()
        .regex(ENV_NAME, "an environment name such as dev, staging or prod (lower-case letters, digits and -)")
        .refine((e) => e !== "default", '"default" is the base stack, not an override'),
      environmentOverrideSchema,
    )
    .optional(),
}).superRefine((stack, ctx) => {
  for (const [envName, override] of Object.entries(stack.environments ?? {})) {
    if (envName in Object.prototype) {
      ctx.addIssue({ code: "custom", path: ["environments", envName], message: `"${envName}" is a reserved name` });
      continue;
    }
    for (const [compName, patch] of Object.entries(override.components ?? {})) {
      const base = stack.components[compName];
      if (!base) {
        ctx.addIssue({
          code: "custom",
          path: ["environments", envName, "components", compName],
          message: `unknown component "${compName}"`,
        });
      } else if (patch.layer !== undefined && patch.layer !== base.layer) {
        ctx.addIssue({
          code: "custom",
          path: ["environments", envName, "components", compName, "layer"],
          message: `cannot change layer of "${compName}" from ${base.layer} to ${String(patch.layer)}`,
        });
      }
    }
  }
});

export type Stack = z.infer<typeof stackSchema>;
export type ComponentSpec = Stack["components"][string];

/** zod says "Invalid key in record" and "expected string, received undefined"; say what to write instead. */
function readable(issue: z.core.$ZodIssue): string {
  if (issue.code === "invalid_key") return issue.issues[0]?.message ?? issue.message;
  if (issue.code === "invalid_type" && issue.message.endsWith("received undefined")) return `required (${issue.expected})`;
  return issue.message;
}

function mergeMap(base: Record<string, string>, patch: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = v as string;
  }
  return out;
}

/**
 * Apply the `environments.<env>` overrides from stack.yaml onto the base stack and re-validate.
 * Passing undefined or "default", or an env with no override block, returns the base stack unchanged.
 */
export function resolveStackEnvironment(stack: Stack, env?: string): Stack {
  const name = normalizeEnv(env);
  if (!name) return stack;
  const override = stack.environments?.[name];
  if (!override) return stack;

  const components: Record<string, Record<string, unknown>> = {};
  for (const [comp, spec] of Object.entries(stack.components)) {
    const patch = override.components?.[comp];
    if (!patch) {
      components[comp] = spec as Record<string, unknown>;
      continue;
    }
    const merged: Record<string, unknown> = { ...(spec as Record<string, unknown>) };
    for (const [k, v] of Object.entries(patch)) {
      if ((k === "env" || k === "proxy") && v && typeof v === "object" && !Array.isArray(v)) {
        const prev = (merged[k] as Record<string, string> | undefined) ?? {};
        merged[k] = mergeMap(prev, v as Record<string, unknown>);
      } else if (v === null) {
        delete merged[k];
      } else {
        merged[k] = v;
      }
    }
    components[comp] = merged;
  }

  const candidate = {
    project: stack.project,
    usage: override.usage ?? stack.usage,
    regionHint: override.regionHint ?? stack.regionHint,
    components,
    mesh: override.mesh ? { ...stack.mesh, ...override.mesh } : stack.mesh,
    policy: stack.policy,
  };
  const checked = stackSchema.safeParse(candidate);
  if (!checked.success) {
    const lines = checked.error.issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${readable(i)}`);
    throw new Error(`Invalid stack.yaml (environment "${name}"):\n${lines.join("\n")}`);
  }
  return { ...checked.data, environments: stack.environments };
}

/** Parse and validate stack.yaml text, optionally applying `--env <name>` overrides. Throws a readable error on invalid input. */
export function parseStack(text: string, options?: { env?: string }): Stack {
  const raw = parse(text);
  const result = stackSchema.safeParse(raw);
  if (!result.success) {
    const lines = result.error.issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${readable(i)}`);
    throw new Error(`Invalid stack.yaml:\n${lines.join("\n")}`);
  }
  // Validate every declared environment override eagerly so typos fail at parse time.
  for (const envName of Object.keys(result.data.environments ?? {})) {
    resolveStackEnvironment(result.data, envName);
  }
  return options?.env ? resolveStackEnvironment(result.data, options.env) : result.data;
}

/** A delivered message is written, read and deleted (acknowledged): three operations. */
export const OPS_PER_MESSAGE = 3;

/**
 * Expected quota consumption for a component, keyed by quota key.
 * Size hints map onto the conventional keys `storageMB` / `storageGB`, and a queue's
 * message count onto `queueOps` (write + read + delete per message under 64 KB) and `queueMessages`
 * (providers that bill per delivered message), a backend's `schedules` onto `scheduledJobs`, and an observability
 * component's volumes onto `logsGB` / `tracesGB` / `activeSeries`.
 */
export function expectedUsageOf(spec: ComponentSpec): Record<string, number> {
  const usage: Record<string, number> = { ...(spec.expectedUsage ?? {}) };
  if (spec.layer === "database" && spec.expectedSizeMB > 0) {
    usage.storageMB = (usage.storageMB ?? 0) + spec.expectedSizeMB;
  }
  if (spec.layer === "backend" && spec.schedules.length > 0) {
    usage.scheduledJobs = (usage.scheduledJobs ?? 0) + spec.schedules.length;
  }
  if (spec.layer === "storage" && spec.expectedSizeGB > 0) {
    usage.storageGB = (usage.storageGB ?? 0) + spec.expectedSizeGB;
  }
  if (spec.layer === "queue" && spec.expectedMessagesPerDay > 0) {
    usage.queueOps = (usage.queueOps ?? 0) + OPS_PER_MESSAGE * spec.expectedMessagesPerDay;
    usage.queueMessages = (usage.queueMessages ?? 0) + spec.expectedMessagesPerDay;
  }
  if (spec.layer === "observability") {
    if (spec.expectedLogsGBPerMonth > 0) usage.logsGB = (usage.logsGB ?? 0) + spec.expectedLogsGBPerMonth;
    if (spec.expectedTracesGBPerMonth > 0) usage.tracesGB = (usage.tracesGB ?? 0) + spec.expectedTracesGBPerMonth;
    if (spec.expectedActiveSeries > 0) usage.activeSeries = (usage.activeSeries ?? 0) + spec.expectedActiveSeries;
  }
  if (spec.layer === "email") {
    if (spec.expectedEmailsPerDay > 0) usage.emailsPerDay = (usage.emailsPerDay ?? 0) + spec.expectedEmailsPerDay;
    const monthly = spec.expectedEmailsPerMonth > 0 ? spec.expectedEmailsPerMonth : spec.expectedEmailsPerDay * 30;
    if (monthly > 0) usage.emailsPerMonth = (usage.emailsPerMonth ?? 0) + monthly;
    if (spec.domain) usage.domains = (usage.domains ?? 0) + 1;
  }
  return usage;
}
