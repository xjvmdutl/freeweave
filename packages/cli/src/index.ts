#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import {
  ComplianceError,
  deployOrder,
  parseStack,
  plan,
  registerAccount,
  tosReviewIssues,
} from "@freeweave/core";
import { metas } from "./adapters.js";
import { renderPlan, table } from "./format.js";
import { loadState, saveState } from "./state.js";

const HELP = `freeweave — weave free-tier cloud services into one stack

Usage:
  freeweave init [--accept-tos]           Accept the ToS notice and write a stack.yaml template
  freeweave adapters                      List adapters, their layers and ToS facts
  freeweave keys add <provider> --account <id>
                                          Register the one account you use on a provider
  freeweave plan [-f stack.yaml] [--providers a,b] [-v]
                                          Show where each component would go and why
  freeweave doctor                        Check ToS reviews and unverified limits
  freeweave up | status | watch | relocate   (not implemented yet)
`;

const NOTICE = `FreeWeave combines the free plans of different providers, one account each.
It does not create accounts, and it refuses a second account on the same provider.
You are responsible for following every provider's terms of service.
Review each provider's terms:
${metas.map((m) => `  - ${m.displayName}: ${m.tos.url}`).join("\n")}`;

const TEMPLATE = `project: my-app
usage: personal          # personal | commercial — commercial excludes non-commercial free plans
regionHint: ap-northeast

components:
  web:
    layer: frontend
    framework: nextjs
    path: ./apps/web
    env:
      API_URL: \${api.url}
  api:
    layer: backend
    runtime: node-edge
    path: ./apps/api
    env:
      DATABASE_URL: \${db.url}
  db:
    layer: database
    engine: postgres
    expectedSizeMB: 200

policy:
  warnAt: 0.8
  autoRelocate: none      # none | stateless
`;

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const cwd = process.cwd();

  switch (command) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return 0;

    case "init": {
      const { values } = parseArgs({ args: rest, options: { "accept-tos": { type: "boolean" } } });
      console.log(NOTICE + "\n");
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
      if (!existsSync("stack.yaml")) {
        writeFileSync("stack.yaml", TEMPLATE);
        console.log("Wrote stack.yaml");
      }
      console.log("Next: freeweave keys add <provider> --account <id>, then freeweave plan");
      return 0;
    }

    case "adapters": {
      console.log(
        table(
          ["id", "layers", "commercial", "intent-clause", "tos-reviewed", "limits"],
          metas.map((m) => [
            m.id,
            m.layers.join(","),
            m.tos.commercialAllowed ? "allowed" : "no",
            m.tos.intentClause ? "yes" : "no",
            m.tos.reviewedAt ?? "never",
            m.limitsVerified ? "verified" : "unverified",
          ]),
        ),
      );
      return 0;
    }

    case "keys": {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: { account: { type: "string" } },
      });
      const [sub, provider] = positionals;
      if (sub !== "add" || !provider || !values.account) {
        console.error("Usage: freeweave keys add <provider> --account <id>");
        return 1;
      }
      if (!metas.some((m) => m.id === provider)) {
        console.error(`Unknown provider "${provider}". Known: ${metas.map((m) => m.id).join(", ")}`);
        return 1;
      }
      const state = requireTos(cwd);
      if (!state) return 1;
      try {
        state.accounts = registerAccount(state.accounts, { provider, accountId: values.account });
      } catch (e) {
        if (e instanceof ComplianceError) {
          console.error(`Refused: ${e.message}`);
          return 1;
        }
        throw e;
      }
      saveState(cwd, state);
      console.log(`Registered ${provider} account ${values.account}.`);
      console.log("(Token storage in the OS keychain and automatic account detection arrive in v0.2.)");
      return 0;
    }

    case "plan": {
      const { values } = parseArgs({
        args: rest,
        options: {
          file: { type: "string", short: "f", default: "stack.yaml" },
          providers: { type: "string" },
          verbose: { type: "boolean", short: "v" },
        },
      });
      const stack = parseStack(readFileSync(values.file!, "utf8"));
      const state = loadState(cwd);
      const registered = new Set([
        ...Object.keys(state.accounts),
        ...(values.providers ? values.providers.split(",").map((s) => s.trim()) : []),
      ]);
      if (registered.size === 0) {
        console.error("No providers registered. Use `freeweave keys add` or pass --providers vercel,neon,...");
        return 1;
      }
      const result = plan({ stack, adapters: metas, registered, history: state.history });
      console.log(`Plan for ${stack.project} (${stack.usage}) — deploy order: ${deployOrder(stack).join(" → ")}\n`);
      console.log(renderPlan(result, values.verbose === true));
      return result.unplaced.length > 0 ? 2 : 0;
    }

    case "doctor": {
      const now = new Date();
      const issues = metas.flatMap((m) => tosReviewIssues(m, now));
      const state = loadState(cwd);
      if (!state.tosAcceptedAt) issues.unshift("ToS notice not accepted yet — run `freeweave init`");
      if (issues.length === 0) {
        console.log("All good.");
        return 0;
      }
      for (const i of issues) console.log(`! ${i}`);
      return 1;
    }

    case "up":
    case "status":
    case "watch":
    case "relocate":
      console.error(`\`freeweave ${command}\` is not implemented yet — see the roadmap in README.md.`);
      return 1;

    default:
      console.error(`Unknown command "${command}".\n\n${HELP}`);
      return 1;
  }
}

function requireTos(cwd: string) {
  const state = loadState(cwd);
  if (!state.tosAcceptedAt) {
    console.error("Run `freeweave init` and accept the ToS notice first.");
    return null;
  }
  return state;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
