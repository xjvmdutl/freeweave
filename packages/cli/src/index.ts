#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { deployOrder, freeTierWarnings, normalizeEnv, plan, tosReviewIssues, type AdapterMeta } from "@freeweave/core";
import { builtInAdapters } from "./adapters.js";
import { checkResources, renderResources } from "./existence.js";
import { loadStackOrError } from "./files.js";
import { loadAdapters } from "./plugins.js";
import { detect } from "./detect.js";
import { renderPlan, table } from "./format.js";
import { keysCommand } from "./keys.js";
import { secretsCommand } from "./secretscmd.js";
import { KeychainStore, type SecretStore } from "./secrets.js";
import { storeFromEnv } from "./secretbundle.js";
import { deployedMap, loadState, saveState } from "./state.js";
import { collectSnapshots, renderStatus } from "./status.js";
import { upCommand } from "./up.js";
import { renderPreflight, runPreflight } from "./preflight.js";
import { graphCommand } from "./graph/command.js";
import { dashboardCommand } from "./dashboard/command.js";
import { demoCommand } from "./demo.js";
import { capacityCommand } from "./capacity.js";
import { downCommand } from "./down.js";
import { runCommand } from "./run.js";
import { healthCommand } from "./health.js";
import { logsCommand } from "./logs.js";
import { backupCommand } from "./backup.js";
import { ciCommand } from "./ci.js";
import { adoptCommand } from "./adopt.js";
import { promptHidden } from "./prompt.js";
import { watchCommand } from "./watch.js";
import { relocateCommand } from "./relocate.js";
import { meshCommand } from "./mesh.js";
import { blocks, chargeable, checkSpendGuards, describeSpend, guardCommand, LAG_NOTE, renderSpendGuards } from "./spendguard.js";

declare const __FREEWEAVE_VERSION__: string | undefined;
const VERSION = typeof __FREEWEAVE_VERSION__ === "string" ? __FREEWEAVE_VERSION__ : "dev";

const HELP = `freeweave — weave free-tier cloud services into one stack

Usage:
  freeweave demo [--port 8081] [--no-open] [--no-dashboard]
                                          Try it with no account or key: a sample app's plan, usage and
                                          dashboard on made-up data (nothing is created)
  freeweave init [--accept-tos]           Accept the ToS notice and write a stack.yaml (drafted from the repo when it can)
  freeweave detect [dir] [--write]        Draft a stack.yaml from the repository (frameworks, wrangler, Prisma, Drizzle)
  freeweave adopt [--providers a,b] [--select 1=db,2=api] [--write]
                                          List resources already on your accounts and bring the chosen ones
                                          under FreeWeave without recreating them (read-only at providers)
  freeweave adapters                      List adapters (built-in and freeweave-adapter-* in package.json)
  freeweave keys add <provider> [--account <id>] [--token-stdin | --keychain]
                                          Verify a token and store it in the OS keychain
                                          (one account per provider; CI: FREEWEAVE_<PROVIDER>_TOKEN)
  freeweave keys add <provider> --setup [--project <id>] [--keyless]
                                          Print how to make that token with the right permissions
                                          (Cloud Run: one gcloud script; printed, never run)
  freeweave keys remove <provider>        Forget a provider's token and account
  freeweave keys list                     Show registered providers
  freeweave secrets set <NAME> [--stdin] [--env <name>]
                                          Keep a value for \${env.NAME} in the OS keychain (hidden prompt; never an argument)
  freeweave secrets list | rm <NAME> [--env <name>]
                                          Names, where each value comes from and who uses it; never values
  freeweave secrets export [-o file] [--no-tokens] [--env <name>]
                                          One encrypted bundle (tokens, secrets, outputs, master key, state)
                                          for another machine or CI (FREEWEAVE_SECRETS + _PASSPHRASE)
  freeweave secrets import [file] [--env <name>]
                                          Put a bundle's values into this machine's keychain
  freeweave status [--warn-at 0.8] [--env <name>]
                                          Live free-tier usage per provider, and whether what up deployed still exists
  freeweave plan [-f stack.yaml] [--env <name>] [--providers a,b] [--live] [-v]
                                          Show where each component would go and why
                                          (--live also checks each key's permissions and names the role to grant)
  freeweave capacity [-f stack.yaml] [--env <name>] [--live] [--providers a,b]
                                          Rank the stack's free-tier bottlenecks, headroom and graduation options
  freeweave up [-f stack.yaml] [--env <name>] [--offline] [--force] [--only <component>] [--recreate <component>] [--domain-wait <min>] [--no-dns] [--allow-unguarded <provider>] [--yes]
                                          Create databases/storage/backends and wire them together
                                          (code that has not changed is skipped; --force redeploys it;
                                          code deleted at its provider is deployed again; --recreate makes an
                                          EMPTY replacement for a deleted database, bucket or queue;
                                          --offline skips live usage, the mesh probe and these checks;
                                          a component's domain: is attached and its DNS records printed,
                                          then checked for up to --domain-wait minutes, default 10;
                                          a provider that can bill you needs its spend guard, see guard)
  freeweave guard [provider ...]          Is each provider's spend guard in place (GCP budget + kill switch, B2 caps)?
  freeweave guard setup <provider> [--yes]
                                          Create what the provider's API allows of the guard, print the rest
  freeweave guard confirm <provider>      Record that you set up a guard FreeWeave can't check
  freeweave down [component ...] [--env <name>] [--keep-data] [--include-adopted] [--yes [--delete-data]]
                                          Delete what up created (data needs the project[/env] name typed;
                                          adopted resources are kept unless --include-adopted)
  freeweave run [-f stack.yaml] [--env <name>] [-c <component> | --all-outputs] -- <command> [args...]
                                          Run a local command (e.g. DB migration, dev server) with the
                                          stack's resolved outputs and keychain secrets in its env
  freeweave graph [--env <name>] [--live] [--open] [--format html|mermaid] [-o file]
                                          See the stack as provider clusters with its wiring
  freeweave dashboard [--env <name>] [--port 8081] [-f stack.yaml]
                                          A local page (127.0.0.1 only, per-run token) to add, wire and edit
                                          components in stack.yaml, see placement and usage, and run up
  freeweave watch [--once] [--health] [--interval <min>] [--webhook <url>] [--no-metrics]
                                          Log usage, forecast limits, probe uptime (--health) and alert before limits or idle pauses hit
  freeweave backup [component] [-f stack.yaml] [--out <file>] [--schema s1,s2]
                                          Create an encrypted Postgres backup (restore: backup restore <component> <file>)
  freeweave ci init [--deploy] [--watch] [--backup] [--force]
                                          Generate GitHub Actions workflows for deploy, quota watch and DB backups
  freeweave relocate <component> --to <provider> [--env <name>] [--offline] [--no-dns] [--apply]
                                          Plan (dry run) or move a deployed component to another provider
                                          (Postgres data is copied with pg_dump/pg_restore)
  freeweave relocate <component> --resume | --rollback | --finish
                                          Continue, undo, or complete a move (--finish deletes the original)
  freeweave mesh status [-f stack.yaml] [--env <name>]
                                          Probe every internal backend: is it closed, and does it accept its callers?
  freeweave mesh rotate <edge | --all> [--apply] [--finish | --rollback] [--env <name>]
                                          Zero-downtime mesh key rotation (two-phase by default, or --apply end-to-end)
  freeweave logs <component> [--since 15m] [--limit 100] [--level all|error]
                                          Read recent scrubbed runtime logs for a deployed component
  freeweave health [-f stack.yaml] [--no-probe]
                                          Check deployed resource existence, public https:// endpoints and mesh links
  freeweave doctor                        Check ToS reviews, unverified limits and spend guards
  freeweave mcp                           Serve FreeWeave tools (detect, plan, status, up, logs, health, graph, relocate, down, doctor) over stdio
  freeweave --version                     Print the version
`;

const notice = (metas: readonly AdapterMeta[]) => `FreeWeave combines the free plans of different providers, one account each.
It does not create accounts, and it refuses a second account on the same provider.
You are responsible for following every provider's terms of service.
Review each provider's terms:
${metas.map((m) => `  - ${m.displayName}: ${m.tos.url}`).join("\n")}`;

const TEMPLATE = `project: my-app
usage: personal          # personal | commercial — commercial skips non-commercial free plans

# Keep only what you need: a single component is a whole stack.
components:
  db:
    layer: database
    engine: postgres     # postgres | mysql | sqlite | mongodb | redis

  # web:
  #   layer: frontend
  #   dist: ./web/dist   # your static build
  #   spa: true
  #   proxy:
  #     /api: \${api.url}
  #
  # api:
  #   layer: backend     # a Worker on Cloudflare, or Docker / Node.js / Python on Render (needs repo:)
  #   path: ./api
  #   env:
  #     DATABASE_URL: \${db.url}
`;

/** Create a file that must not exist yet; false if it does. One call, so nothing can slip in between. */
function writeNew(path: string, text: string): boolean {
  try {
    writeFileSync(path, text, { flag: "wx" });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const cwd = process.cwd();
  if (command === undefined || ["--version", "version", "help", "--help", "-h"].includes(command)) {
    console.log(command === "--version" || command === "version" ? VERSION : HELP);
    return 0;
  }
  const { adapters, origins, problems } = await loadAdapters(builtInAdapters, cwd);
  for (const p of problems) console.error(`note: ${p}`);
  const metas = adapters.map((a) => a.meta);
  // The keychain, or in CI the bundle in FREEWEAVE_SECRETS. Opened once, and only by commands that need it.
  let opened: Promise<SecretStore> | undefined;
  const store = () => (opened ??= storeFromEnv(process.env, cwd, () => new KeychainStore()));

  switch (command) {
    case "init": {
      const { values } = parseArgs({ args: rest, options: { "accept-tos": { type: "boolean" } } });
      console.log(notice(metas) + "\n");
      let accepted = values["accept-tos"] === true;
      if (!accepted && process.stdin.isTTY) {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        accepted = /^y(es)?$/i.test((await rl.question("I understand and will follow each provider's terms [y/N] ")).trim());
        rl.close();
      }
      if (!accepted) {
        console.error("Not accepted. Re-run with --accept-tos once you have read the notice.");
        return 1;
      }
      const state = loadState(cwd);
      state.tosAcceptedAt = new Date().toISOString();
      saveState(cwd, state);
      const { draft, yaml } = detect(cwd);
      const found = Object.keys(draft.components);
      if (writeNew("stack.yaml", found.length > 0 ? yaml : TEMPLATE)) {
        console.log(found.length > 0 ? `Wrote stack.yaml from this repository (${found.join(", ")}) — check the comments` : "Wrote stack.yaml (template)");
      }
      console.log("Next: freeweave plan (no account needed), then freeweave keys add <provider> and freeweave up");
      return 0;
    }

    case "adapters": {
      console.log(
        table(
          ["id", "source", "layers", "commercial", "intent-clause", "tos-reviewed", "limits", "verify", "usage"],
          adapters.map(({ meta: m, implemented }) => [
            m.id,
            origins[m.id] ?? "?",
            m.layers.join(","),
            m.tos.commercialAllowed ? "allowed" : "no",
            m.tos.intentClause ? "yes" : "no",
            m.tos.reviewedAt ?? "never",
            m.limitsVerified ? "verified" : "unverified",
            implemented.verify ? "yes" : "-",
            implemented.quota ? "yes" : "-",
          ]),
        ),
      );
      return 0;
    }

    case "keys":
      return keysCommand(rest, { adapters, store: await store(), cwd });

    case "secrets":
      return secretsCommand(rest, { store: await store(), cwd });

    case "status": {
      const { values } = parseArgs({
        args: rest,
        options: {
          "warn-at": { type: "string", default: "0.8" },
          env: { type: "string" },
        },
      });
      const envName = normalizeEnv(values.env);
      const state = loadState(cwd, envName);
      if (Object.keys(state.accounts).length === 0) {
        console.error("No providers registered. Use `freeweave keys add <provider>`.");
        return 1;
      }
      const { snapshots, problems } = await collectSnapshots(state, adapters, await store());
      console.log(renderStatus(snapshots, problems, Number(values["warn-at"])));
      const checks = await checkResources(state, adapters, await store());
      if (checks.length) console.log(`\nDeployed resources${envName ? ` (${envName})` : ""}\n${renderResources(checks)}`);
      return 0;
    }

    case "plan": {
      const { values } = parseArgs({
        args: rest,
        options: {
          file: { type: "string", short: "f", default: "stack.yaml" },
          env: { type: "string" },
          providers: { type: "string" },
          live: { type: "boolean" },
          verbose: { type: "boolean", short: "v" },
        },
      });
      const envName = normalizeEnv(values.env);
      const stack = loadStackOrError(cwd, values.file!, console.error, envName);
      if (!stack) return 1;
      const state = loadState(cwd, envName);
      const registered = new Set([
        ...Object.keys(state.accounts),
        ...(values.providers ? values.providers.split(",").map((s) => s.trim()) : []),
      ]);
      // Nothing registered yet: preview against every adapter, so the first `plan` works before any sign-up.
      const preview = registered.size === 0;
      if (preview) for (const m of metas) registered.add(m.id);
      let snapshots = {};
      if (values.live) {
        const live = await collectSnapshots(state, adapters, await store());
        snapshots = live.snapshots;
        for (const p of live.problems) console.log(`- ${p}`);
      }
      const result = plan({ stack, adapters: metas, registered, snapshots, history: state.history, deployed: deployedMap(state) });
      console.log(`Plan for ${stack.project}${envName ? ` [${envName}]` : ""} (${stack.usage}) — deploy order: ${deployOrder(stack).join(" → ")}`);
      if (preview) console.log("Preview: no accounts registered, so every provider is considered. `freeweave keys add <provider>` to plan with yours.");
      console.log(values.live ? "Using live usage where available.\n" : "Assuming nothing used yet (add --live for real usage).\n");
      console.log(renderPlan(result, values.verbose === true, freeTierWarnings(stack, result.placements, metas)));
      if (values.live) {
        // Can each registered credential do what `up` will ask of it? Read-only calls, before anything exists.
        const specs = new Map(Object.keys(state.accounts).map((p) => [p, result.placements.filter((x) => x.provider === p).map((x) => stack.components[x.component]!)]));
        const checks = renderPreflight(await runPreflight(specs, state, adapters, await store()));
        if (checks.length) console.log(`\nPermissions\n${checks.join("\n")}`);
      }
      // Providers that can bill you: their guard status live with --live, what they need otherwise.
      const used = [...new Set(result.placements.map((p) => p.provider))];
      const checked = values.live ? used.filter((p) => state.accounts[p]) : [];
      const guards = checked.length ? await checkSpendGuards(state, adapters, await store(), process.env, checked) : [];
      const needs = describeSpend(adapters, used.filter((p) => !checked.includes(p)));
      if (guards.length || needs.length) {
        console.log("\nSpend guards (providers that can bill you)");
        if (guards.length) console.log(renderSpendGuards(guards));
        for (const line of needs) console.log(line);
        console.log(LAG_NOTE);
      }
      return result.unplaced.length > 0 ? 2 : 0;
    }

    case "detect": {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { write: { type: "boolean" } } });
      const { draft, yaml } = detect(positionals[0] ?? cwd);
      if (!values.write) {
        console.log(yaml.trimEnd());
        return Object.keys(draft.components).length > 0 ? 0 : 2;
      }
      if (!writeNew("stack.yaml", yaml)) {
        console.error("stack.yaml already exists; run without --write to print the draft and compare.");
        return 1;
      }
      console.log(`Wrote stack.yaml (${Object.keys(draft.components).join(", ") || "no components found"})`);
      return 0;
    }

    case "doctor": {
      const now = new Date();
      const issues = metas.flatMap((m) => tosReviewIssues(m, now));
      const state = loadState(cwd);
      if (!state.tosAcceptedAt) issues.unshift("ToS notice not accepted yet — run `freeweave init`");
      const billable = chargeable(adapters, Object.keys(state.accounts)).map((a) => a.meta.id);
      if (billable.length) {
        for (const c of await checkSpendGuards(state, adapters, await store(), process.env, billable)) {
          if (blocks(c)) {
            const what = c.status === "missing" ? "missing" : "can't be checked and isn't confirmed";
            issues.push(`${c.provider} can bill you and its spend guard (${c.guard}) ${what} — \`freeweave guard ${c.provider}\` shows the steps`);
          }
          for (const w of c.warnings) issues.push(`${c.provider}: ${w}`);
        }
      }
      if (issues.length === 0) {
        console.log("All good.");
        return 0;
      }
      for (const i of issues) console.log(`! ${i}`);
      return 1;
    }

    case "up":
      return upCommand(rest, {
        adapters,
        store: await store(),
        cwd,
        confirm: process.stdin.isTTY
          ? async (q) => {
              const rl = createInterface({ input: process.stdin, output: process.stdout });
              const answer = await rl.question(q);
              rl.close();
              return /^y(es)?$/i.test(answer.trim());
            }
          : undefined,
      });

    case "down":
      return downCommand(rest, {
        adapters,
        store: await store(),
        cwd,
        ask: process.stdin.isTTY
          ? async (q) => {
              const rl = createInterface({ input: process.stdin, output: process.stdout });
              const answer = await rl.question(q);
              rl.close();
              return answer;
            }
          : undefined,
      });

    case "run":
      return runCommand(rest, { store: await store(), cwd });

    case "guard":
      return guardCommand(rest, {
        adapters,
        store: await store(),
        cwd,
        confirm: process.stdin.isTTY
          ? async (q) => {
              const rl = createInterface({ input: process.stdin, output: process.stdout });
              const answer = await rl.question(q);
              rl.close();
              return /^y(es)?$/i.test(answer.trim());
            }
          : undefined,
      });

    case "demo":
      return demoCommand(rest, { adapters });

    case "capacity":
      return capacityCommand(rest, { adapters, store: await store(), cwd });

    case "graph":
      return graphCommand(rest, { adapters, store: await store(), cwd });

    case "dashboard":
      return dashboardCommand(rest, { adapters, store: await store(), cwd });

    case "mesh":
      return meshCommand(rest, {
        adapters,
        store: await store(),
        cwd,
        confirm: process.stdin.isTTY
          ? async (q) => {
              const rl = createInterface({ input: process.stdin, output: process.stdout });
              const answer = await rl.question(q);
              rl.close();
              return /^y(es)?$/i.test(answer.trim());
            }
          : undefined,
      });

    case "logs":
      return logsCommand(rest, { adapters, store: await store(), cwd });

    case "health":
      return healthCommand(rest, { adapters, store: await store(), cwd });

    case "watch":
      return watchCommand(rest, { adapters, store: await store(), cwd });

    case "backup":
      return backupCommand(rest, {
        store: await store(),
        cwd,
        ask: process.stdin.isTTY
          ? async (q) => {
              const rl = createInterface({ input: process.stdin, output: process.stdout });
              const answer = await rl.question(q);
              rl.close();
              return answer;
            }
          : undefined,
      });

    case "ci":
      return ciCommand(rest, { cwd });

    case "adopt":
      return adoptCommand(rest, {
        adapters,
        store: await store(),
        cwd,
        ask: process.stdin.isTTY
          ? async (q) => {
              const rl = createInterface({ input: process.stdin, output: process.stdout });
              const answer = await rl.question(q);
              rl.close();
              return answer;
            }
          : undefined,
        askSecret: process.stdin.isTTY ? (q) => promptHidden(q) : undefined,
      });

    case "relocate":
      return relocateCommand(rest, {
        adapters,
        store: await store(),
        cwd,
        ask: process.stdin.isTTY
          ? async (q) => {
              const rl = createInterface({ input: process.stdin, output: process.stdout });
              const answer = await rl.question(q);
              rl.close();
              return answer;
            }
          : undefined,
      });

    case "mcp":
      // Loaded on demand: the MCP SDK is half the bundle.
      return (await import("./mcp.js")).mcpCommand(main, VERSION);

    default:
      console.error(`Unknown command "${command}".\n\n${HELP}`);
      return 1;
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
