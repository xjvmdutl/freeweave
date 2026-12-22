import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseStack, type Stack } from "@freeweave/core";

export interface CiDeps {
  cwd: string;
  log?: (s: string) => void;
  error?: (s: string) => void;
}

const USAGE = "Usage: freeweave ci init [-f stack.yaml] [--deploy] [--watch] [--backup] [--force]";

function deployWorkflow(stackFile: string): string {
  const f = stackFile === "stack.yaml" ? "" : ` -f ${stackFile}`;
  return `name: FreeWeave Deploy

on:
  push:
    branches: [main]
  workflow_dispatch:

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: Deploy stack
        run: npx -y freeweave up${f} --yes
        env:
          FREEWEAVE_SECRETS: \${{ secrets.FREEWEAVE_SECRETS }}
          FREEWEAVE_SECRETS_PASSPHRASE: \${{ secrets.FREEWEAVE_SECRETS_PASSPHRASE }}
`;
}

function watchWorkflow(stackFile: string): string {
  const f = stackFile === "stack.yaml" ? "" : ` -f ${stackFile}`;
  return `name: FreeWeave Quota Watch

on:
  schedule:
    - cron: "17 * * * *"
  workflow_dispatch:

jobs:
  watch:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - uses: actions/cache@v4
        with:
          path: .freeweave/usage.jsonl
          key: freeweave-usage-\${{ github.run_id }}
          restore-keys: freeweave-usage-
      - name: Check free-tier usage and forecast limits
        run: npx -y freeweave watch --once${f}
        env:
          FREEWEAVE_SECRETS: \${{ secrets.FREEWEAVE_SECRETS }}
          FREEWEAVE_SECRETS_PASSPHRASE: \${{ secrets.FREEWEAVE_SECRETS_PASSPHRASE }}
          FREEWEAVE_WEBHOOK_URL: \${{ secrets.FREEWEAVE_WEBHOOK_URL }}
`;
}

function backupWorkflow(stackFile: string, dbComponent: string): string {
  const f = stackFile === "stack.yaml" ? "" : ` -f ${stackFile}`;
  return `name: FreeWeave Encrypted DB Backup

on:
  schedule:
    - cron: "17 3 * * *"
  workflow_dispatch:

jobs:
  backup:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: Install PostgreSQL client tools
        run: sudo apt-get update && sudo apt-get install -y postgresql-client
      - name: Create encrypted backup
        run: npx -y freeweave backup ${dbComponent}${f} --out backup.pgc.enc
        env:
          FREEWEAVE_SECRETS: \${{ secrets.FREEWEAVE_SECRETS }}
          FREEWEAVE_SECRETS_PASSPHRASE: \${{ secrets.FREEWEAVE_SECRETS_PASSPHRASE }}
          FREEWEAVE_BACKUP_PASSPHRASE: \${{ secrets.FREEWEAVE_BACKUP_PASSPHRASE }}
      - uses: actions/upload-artifact@v4
        with:
          name: freeweave-backup-${dbComponent}-\${{ github.run_id }}
          path: backup.pgc.enc
          retention-days: 14
`;
}

/**
 * `freeweave ci init` — generate GitHub Actions workflows wired to `FREEWEAVE_SECRETS`
 * (deploy on push, hourly quota watch, and nightly encrypted Postgres backup).
 */
export async function ciCommand(args: string[], deps: CiDeps): Promise<number> {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;

  if (args[0] !== "init") {
    error(USAGE);
    return 1;
  }

  let values: { file?: string; deploy?: boolean; watch?: boolean; backup?: boolean; force?: boolean };
  try {
    values = parseArgs({
      args: args.slice(1),
      options: {
        file: { type: "string", short: "f", default: "stack.yaml" },
        deploy: { type: "boolean" },
        watch: { type: "boolean" },
        backup: { type: "boolean" },
        force: { type: "boolean" },
      },
    }).values;
  } catch (e) {
    error(e instanceof Error ? e.message : String(e));
    error(USAGE);
    return 1;
  }

  const stackPath = resolve(deps.cwd, values.file!);
  let stack: Stack | null = null;
  if (existsSync(stackPath)) {
    try {
      stack = parseStack(readFileSync(stackPath, "utf8"));
    } catch (e) {
      error(`Could not parse ${values.file}: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
  }

  const pgDbs = stack
    ? Object.entries(stack.components)
        .filter(([, s]) => s.layer === "database" && s.engine === "postgres")
        .map(([n]) => n)
    : [];

  const explicit = Boolean(values.deploy || values.watch || values.backup);
  const wantDeploy = explicit ? Boolean(values.deploy) : true;
  const wantWatch = explicit ? Boolean(values.watch) : true;
  const wantBackup = explicit ? Boolean(values.backup) : pgDbs.length > 0;

  const files: { name: string; content: string }[] = [];
  if (wantDeploy) files.push({ name: "freeweave-deploy.yml", content: deployWorkflow(values.file!) });
  if (wantWatch) files.push({ name: "freeweave-watch.yml", content: watchWorkflow(values.file!) });
  if (wantBackup) files.push({ name: "freeweave-backup.yml", content: backupWorkflow(values.file!, pgDbs[0] ?? "db") });

  const dir = join(deps.cwd, ".github", "workflows");
  mkdirSync(dir, { recursive: true });

  const written: string[] = [];
  const skipped: string[] = [];
  for (const f of files) {
    const dest = join(dir, f.name);
    try {
      writeFileSync(dest, f.content, { flag: values.force ? "w" : "wx" });
      written.push(`.github/workflows/${f.name}`);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") {
        skipped.push(`.github/workflows/${f.name}`);
      } else {
        throw e;
      }
    }
  }

  for (const p of written) log(`Wrote ${p}`);
  for (const p of skipped) log(`Skipped ${p} (already exists; pass --force to overwrite)`);

  log("\nNext — upload your encrypted secrets bundle to GitHub Actions:");
  log("  freeweave secrets export | gh secret set FREEWEAVE_SECRETS");
  log("  gh secret set FREEWEAVE_SECRETS_PASSPHRASE");
  if (wantWatch) log("  gh secret set FREEWEAVE_WEBHOOK_URL        # optional Discord or Slack webhook");
  if (wantBackup) log("  gh secret set FREEWEAVE_BACKUP_PASSPHRASE  # 12+ character passphrase for DB backups");

  return 0;
}
