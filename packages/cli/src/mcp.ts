import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";

/** Runs one CLI command (argv without "freeweave") and returns its exit code. */
export type RunCommand = (argv: string[]) => Promise<number>;

export interface ToolResult {
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

/**
 * Runs a command with console output captured. Over stdio, stdout carries the MCP
 * protocol, so nothing a command prints may reach it. Calls run one at a time
 * because the console is shared.
 */
export function capturingRunner(run: RunCommand): (argv: string[]) => Promise<{ code: number; output: string }> {
  let queue: Promise<unknown> = Promise.resolve();
  return (argv) => {
    const next = queue.then(async () => {
      const lines: string[] = [];
      const push = (...args: unknown[]) => lines.push(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
      const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error };
      console.log = console.info = console.warn = console.error = push;
      try {
        const code = await run(argv);
        return { code, output: lines.join("\n") };
      } catch (e) {
        lines.push(e instanceof Error ? e.message : String(e));
        return { code: 1, output: lines.join("\n") };
      } finally {
        Object.assign(console, saved);
      }
    });
    queue = next.catch(() => {});
    return next;
  };
}

const text = (s: string, isError = false): ToolResult => ({ content: [{ type: "text", text: s || "(no output)" }], ...(isError ? { isError } : {}) });

/** The FreeWeave tools, on a server not yet connected to a transport. */
export function createMcpServer(run: RunCommand, version: string): McpServer {
  const exec = capturingRunner(run);
  const server = new McpServer({ name: "freeweave", version });
  const file = z.string().optional().describe("Stack file, relative to the working directory (default stack.yaml)");

  server.registerTool(
    "freeweave_status",
    {
      title: "Free-tier usage",
      description: "Live free-tier usage per registered provider, with warnings near the limits.",
      inputSchema: { warnAt: z.number().min(0).max(1).optional().describe("Warn at this share of a limit (default 0.8)") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ warnAt }) => {
      const r = await exec(["status", ...(warnAt === undefined ? [] : ["--warn-at", String(warnAt)])]);
      return text(r.output, r.code !== 0);
    },
  );

  server.registerTool(
    "freeweave_plan",
    {
      title: "Plan placement",
      description:
        "Where each component of the stack would go and why: hard filters (terms of service, layers, limits), then scores. " +
        "Changes nothing. Exit code 2 means some components could not be placed.",
      inputSchema: {
        file,
        live: z.boolean().optional().describe("Use live usage instead of assuming nothing is used"),
        providers: z.array(z.string()).optional().describe("Extra providers to consider even without a token"),
        verbose: z.boolean().optional().describe("Show every candidate's score"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ file: f, live, providers, verbose }) => {
      const argv = ["plan"];
      if (f) argv.push("-f", f);
      if (live) argv.push("--live");
      if (providers?.length) argv.push("--providers", providers.join(","));
      if (verbose) argv.push("-v");
      const r = await exec(argv);
      return text(r.output, r.code === 1);
    },
  );

  server.registerTool(
    "freeweave_up",
    {
      title: "Deploy the stack",
      description:
        "Creates databases, storage, queues and backends on the user's free-plan accounts and wires them together. " +
        "Without confirm it only shows what would be created or redeployed. Show that preview to the user and " +
        "call again with confirm: true only after they approve it. It refuses a provider that can bill the user " +
        "(Cloud Run, B2) until its spend guard is in place; only the user can override that, from the CLI.",
      inputSchema: {
        file,
        offline: z.boolean().optional().describe("Plan without reading live usage"),
        confirm: z.boolean().default(false).describe("true = deploy for real; the user has approved the preview"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ file: f, offline, confirm }) => {
      const argv = ["up"];
      if (f) argv.push("-f", f);
      if (offline) argv.push("--offline");
      if (confirm) argv.push("--yes");
      const r = await exec(argv);
      if (!confirm && /re-run with --yes/.test(r.output)) {
        const preview = r.output.replace(/\n?Not interactive: re-run with --yes to deploy\.\s*$/, "");
        return text(`${preview}\n\nPreview only — nothing was created. Ask the user, then call freeweave_up with confirm: true.`);
      }
      return text(r.output, r.code !== 0);
    },
  );

  server.registerTool(
    "freeweave_detect",
    {
      title: "Draft stack.yaml",
      description:
        "Reads the repository (package.json, wrangler, Prisma, Drizzle, .env.example) and returns a stack.yaml draft with " +
        "a comment on every guess. Writes nothing. Review it with the user, refine it from the code if needed, then save it " +
        "as stack.yaml and run freeweave_plan.",
      inputSchema: { dir: z.string().optional().describe("Repository directory (default: the working directory)") },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ dir }) => {
      const r = await exec(["detect", ...(dir ? [dir] : [])]);
      return text(r.output, r.code === 1);
    },
  );

  server.registerTool(
    "freeweave_keys_setup",
    {
      title: "Provider credential setup guide",
      description:
        "Prints the steps (and for Cloud Run, a gcloud script to review) to create an API token or credential for a provider, " +
        "then register it with `freeweave keys add <provider>`. Read-only: runs nothing and never sees or stores tokens — " +
        "have the user run `freeweave keys add <provider>` in their own terminal so the token stays out of the conversation.",
      inputSchema: {
        provider: z
          .string()
          .min(1)
          .describe("Provider id (e.g. cloudflare, neon, render, cloudrun, supabase, vercel, netlify, b2, tidb, turso, upstash, atlas, grafana)"),
        project: z.string().optional().describe("GCP project id (Cloud Run only)"),
        keyless: z.boolean().optional().describe("Set up impersonation instead of a service-account JSON key (Cloud Run only)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ provider, project, keyless }) => {
      const argv = ["keys", "add", provider, "--setup"];
      if (project) argv.push("--project", project);
      if (keyless) argv.push("--keyless");
      const r = await exec(argv);
      return text(r.output, r.code !== 0);
    },
  );

  server.registerTool(
    "freeweave_doctor",
    {
      title: "Check terms reviews and spend guards",
      description:
        "Reports adapters whose terms review is missing or stale, limits that were never verified, and registered " +
        "providers that can bill the user without a spend guard in place (GCP budget + kill switch, B2 caps).",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      const r = await exec(["doctor"]);
      return text(r.output, false);
    },
  );

  server.registerTool(
    "freeweave_logs",
    {
      title: "Component runtime logs",
      description:
        "Reads recent runtime logs for a deployed component (e.g. Render, Google Cloud Run). Read-only; every line " +
        "is scrubbed so credentials never enter the conversation.",
      inputSchema: {
        component: z.string().min(1).describe("Component name from stack.yaml"),
        file,
        since: z.string().optional().describe('Relative duration (e.g. "15m", "2h", "1d") or ISO timestamp (default "15m")'),
        limit: z.number().int().min(1).max(500).optional().describe("Maximum log lines to return (default 100)"),
        level: z.enum(["all", "error"]).optional().describe('Filter to errors/warnings ("error") or return everything ("all")'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ component, file: f, since, limit, level }) => {
      const argv = ["logs", component];
      if (f) argv.push("-f", f);
      if (since) argv.push("--since", since);
      if (limit !== undefined) argv.push("--limit", String(limit));
      if (level) argv.push("--level", level);
      const r = await exec(argv);
      return text(r.output, r.code !== 0);
    },
  );

  server.registerTool(
    "freeweave_health",
    {
      title: "Check deployed health",
      description:
        "Checks that deployed resources still exist at their providers, probes public https:// endpoints, and verifies " +
        "internal mesh links when present. Read-only.",
      inputSchema: {
        file,
        probe: z.boolean().optional().describe("Probe public https:// URLs (default true)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ file: f, probe }) => {
      const argv = ["health"];
      if (f) argv.push("-f", f);
      if (probe === false) argv.push("--no-probe");
      const r = await exec(argv);
      return text(r.output, r.code !== 0);
    },
  );

  server.registerTool(
    "freeweave_graph",
    {
      title: "Stack topology diagram (Mermaid)",
      description:
        "Returns the stack's provider clusters, wiring and cross-cloud links as a Mermaid flowchart suitable for " +
        "rendering inline. Read-only.",
      inputSchema: {
        file,
        live: z.boolean().optional().describe("Include live free-tier usage and alerts"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ file: f, live }) => {
      const argv = ["graph", "--format", "mermaid"];
      if (f) argv.push("-f", f);
      if (live) argv.push("--live");
      const r = await exec(argv);
      return text(r.output, r.code !== 0);
    },
  );

  server.registerTool(
    "freeweave_relocate",
    {
      title: "Plan or run a component relocation",
      description:
        "Plans or executes moving a deployed component to another provider. Without action (or action='plan') it is a " +
        "read-only dry run. Mutations (apply, resume, rollback, finish) require confirm: true after showing the plan to the user.",
      inputSchema: {
        component: z.string().min(1).describe("Component name to relocate"),
        to: z.string().optional().describe("Target provider id (required for plan and apply)"),
        action: z.enum(["plan", "apply", "resume", "rollback", "finish"]).default("plan"),
        file,
        offline: z.boolean().optional().describe("Skip live usage checks"),
        confirm: z.boolean().default(false).describe("true = execute the mutation after user approval"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ component, to, action, file: f, offline, confirm }) => {
      if (action !== "plan" && !confirm) {
        if (action === "apply" && to) {
          const previewArgs = ["relocate", component, "--to", to];
          if (f) previewArgs.push("-f", f);
          if (offline) previewArgs.push("--offline");
          const r = await exec(previewArgs);
          return text(`${r.output}\n\nPreview only — nothing was changed. Ask the user, then call freeweave_relocate with action: "apply" and confirm: true.`, r.code !== 0);
        }
        return text(`Preview only — ask the user to confirm \`freeweave relocate ${component} --${action}\`, then call again with confirm: true.`);
      }
      const argv = ["relocate", component];
      if (to) argv.push("--to", to);
      if (f) argv.push("-f", f);
      if (offline) argv.push("--offline");
      if (action === "apply") argv.push("--apply", "--yes");
      else if (action === "resume") argv.push("--resume");
      else if (action === "rollback") argv.push("--rollback");
      else if (action === "finish") argv.push("--finish", "--yes");
      const r = await exec(argv);
      return text(r.output, r.code !== 0);
    },
  );

  server.registerTool(
    "freeweave_down",
    {
      title: "Teardown stateless components (keep data)",
      description:
        "Deletes deployed code components (frontends and backends) while keeping databases, buckets and queues " +
        "(--keep-data is always enforced). Deleting stateful data is never allowed from MCP — have the user run " +
        "`freeweave down` in their own terminal. Without confirm: true it returns a preview only.",
      inputSchema: {
        components: z.array(z.string()).optional().describe("Specific component names to delete (default: all stateless components)"),
        file,
        confirm: z.boolean().default(false).describe("true = delete the previewed stateless components after user approval"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ components, file: f, confirm }) => {
      const argv = ["down", ...(components ?? []), "--keep-data"];
      if (f) argv.push("-f", f);
      if (confirm) argv.push("--yes");
      const r = await exec(argv);
      if (!confirm && /re-run with --yes/.test(r.output)) {
        const preview = r.output.replace(/\n?Not interactive: re-run with --yes[^\n]*\s*$/, "");
        return text(`${preview}\n\nPreview only — nothing was deleted (data is kept). Ask the user, then call freeweave_down with confirm: true.`);
      }
      return text(r.output, r.code !== 0);
    },
  );

  return server;
}

/** `freeweave mcp`: serve the tools over stdio until the client disconnects. */
export async function mcpCommand(run: RunCommand, version: string, transport: Transport = new StdioServerTransport()): Promise<number> {
  const server = createMcpServer(run, version);
  const closed = new Promise<void>((done) => {
    server.server.onclose = () => done();
  });
  await server.connect(transport);
  console.error(`freeweave ${version} MCP server on stdio`);
  await closed;
  return 0;
}
