#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { deployOrder, freeTierWarnings, normalizeEnv, plan, tosReviewIssues, type AdapterMeta, type QuotaSnapshot } from "@freeweave/core";
import { builtInAdapters } from "./adapters.js";
import { checkResources, renderResources } from "./existence.js";
import { loadStackOrError } from "./files.js";
import { loadAdapters } from "./plugins.js";
import { detect } from "./detect.js";
import { renderPlan, table } from "./format.js";
import { commandHelp, HELP, wantsHelp } from "./help.js";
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
  if (command === undefined || command === "--help" || command === "-h") {
    console.log(HELP);
    return 0;
  }
  if (command === "--version" || command === "version") {
    console.log(VERSION);
    return 0;
  }
  if (command === "help") {
    const target = rest[0];
    if (!target || target === "--help" || target === "-h") {
      console.log(HELP);
      return 0;
    }
    const text = commandHelp(target);
    if (!text) {
      console.error(`Unknown command "${target}".\n\n${HELP}`);
      return 1;
    }
    console.log(text.trimEnd());
    return 0;
  }
  if (wantsHelp(rest)) {
    const text = commandHelp(command);
    if (!text) {
      console.error(`Unknown command "${command}".\n\n${HELP}`);
      return 1;
    }
    console.log(text.trimEnd());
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
      let snapshots: Record<string, QuotaSnapshot> = {};
      let failedSnapshots: Set<string> | undefined;
      if (values.live) {
        const live = await collectSnapshots(state, adapters, await store());
        snapshots = live.snapshots;
        failedSnapshots = live.failed;
        for (const p of live.problems) console.log(`- ${p}`);
        for (const snap of Object.values(live.snapshots)) {
          for (const w of snap.warnings ?? []) console.log(`! ${snap.provider}: ${w}`);
        }
      }
      const result = plan({ stack, adapters: metas, registered, snapshots, failedSnapshots, history: state.history, deployed: deployedMap(state) });
      console.log(`Plan for ${stack.project}${envName ? ` [${envName}]` : ""} (${stack.usage}) — deploy order: ${deployOrder(stack).join(" → ")}`);
      if (preview) console.log("Preview: no accounts registered, so every provider is considered. `freeweave keys add <provider>` to plan with yours.");
      const anyLiveUsages = Object.values(snapshots).some((s) => s.usages.length > 0);
      const usageNote = !values.live
        ? "Assuming nothing used yet (add --live for real usage).\n"
        : Object.keys(state.accounts).length === 0
          ? "Assuming nothing used yet (no accounts registered).\n"
          : !anyLiveUsages && (failedSnapshots?.size ?? 0) > 0
            ? "Live usage could not be read for any provider; remaining quotas are unverified.\n"
            : (failedSnapshots?.size ?? 0) > 0
              ? "Using live usage where available (some providers failed — marked ? below).\n"
              : "Using live usage where available.\n";
      console.log(usageNote);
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
