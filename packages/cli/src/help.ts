export interface CommandHelpEntry {
  command: string;
  usage: string;
}

const ENTRIES: readonly CommandHelpEntry[] = [
  {
    command: "demo",
    usage: `  freeweave demo [--port 8081] [--no-open] [--no-dashboard]
                                          Try it with no account or key: a sample app's plan, usage and
                                          dashboard on made-up data (nothing is created)`,
  },
  {
    command: "init",
    usage: `  freeweave init [--accept-tos]           Accept the ToS notice and write a stack.yaml (drafted from the repo when it can)`,
  },
  {
    command: "detect",
    usage: `  freeweave detect [dir] [--write]        Draft a stack.yaml from the repository (frameworks, wrangler, Prisma, Drizzle)`,
  },
  {
    command: "adopt",
    usage: `  freeweave adopt [--providers a,b] [--select 1=db,2=api] [--write]
                                          List resources already on your accounts and bring the chosen ones
                                          under FreeWeave without recreating them (read-only at providers)`,
  },
  {
    command: "adapters",
    usage: `  freeweave adapters                      List adapters (built-in and freeweave-adapter-* in package.json)`,
  },
  {
    command: "keys",
    usage: `  freeweave keys add <provider> [--account <id>] [--token-stdin | --keychain]
                                          Verify a token and store it in the OS keychain
                                          (one account per provider; CI: FREEWEAVE_<PROVIDER>_TOKEN)
  freeweave keys add <provider> --setup [--project <id>] [--keyless]
                                          Print how to make that token with the right permissions
                                          (Cloud Run: one gcloud script; printed, never run)
  freeweave keys remove <provider>        Forget a provider's token and account
  freeweave keys list                     Show registered providers`,
  },
  {
    command: "secrets",
    usage: `  freeweave secrets set <NAME> [--stdin] [--env <name>]
                                          Keep a value for \${env.NAME} in the OS keychain (hidden prompt; never an argument)
  freeweave secrets list | rm <NAME> [--env <name>]
                                          Names, where each value comes from and who uses it; never values
  freeweave secrets export [-o file] [--no-tokens] [--env <name>]
                                          One encrypted bundle (tokens, secrets, outputs, master key, state)
                                          for another machine or CI (FREEWEAVE_SECRETS + _PASSPHRASE)
  freeweave secrets import [file] [--env <name>]
                                          Put a bundle's values into this machine's keychain`,
  },
  {
    command: "status",
    usage: `  freeweave status [--warn-at 0.8] [--env <name>]
                                          Live free-tier usage per provider, and whether what up deployed still exists`,
  },
  {
    command: "plan",
    usage: `  freeweave plan [-f stack.yaml] [--env <name>] [--providers a,b] [--live] [-v]
                                          Show where each component would go and why
                                          (--live also checks each key's permissions and names the role to grant)`,
  },
  {
    command: "capacity",
    usage: `  freeweave capacity [-f stack.yaml] [--env <name>] [--live] [--providers a,b]
                                          Rank the stack's free-tier bottlenecks, headroom and graduation options`,
  },
  {
    command: "up",
    usage: `  freeweave up [-f stack.yaml] [--env <name>] [--offline] [--force] [--only <component>] [--recreate <component>] [--domain-wait <min>] [--no-dns] [--allow-unguarded <provider>] [--yes]
                                          Create databases/storage/backends and wire them together
                                          (code that has not changed is skipped; --force redeploys it;
                                          code deleted at its provider is deployed again; --recreate makes an
                                          EMPTY replacement for a deleted database, bucket or queue;
                                          --offline skips live usage, the mesh probe and these checks;
                                          a component's domain: is attached and its DNS records printed,
                                          then checked for up to --domain-wait minutes, default 10;
                                          a provider that can bill you needs its spend guard, see guard)`,
  },
  {
    command: "guard",
    usage: `  freeweave guard [provider ...]          Is each provider's spend guard in place (GCP budget + kill switch, B2 caps)?
  freeweave guard setup <provider> [--yes]
                                          Create what the provider's API allows of the guard, print the rest
  freeweave guard confirm <provider>      Record that you set up a guard FreeWeave can't check`,
  },
  {
    command: "down",
    usage: `  freeweave down [component ...] [--env <name>] [--keep-data] [--include-adopted] [--yes [--delete-data]]
                                          Delete what up created (data needs the project[/env] name typed;
                                          adopted resources are kept unless --include-adopted)`,
  },
  {
    command: "run",
    usage: `  freeweave run [-f stack.yaml] [--env <name>] [-c <component> | --all-outputs] -- <command> [args...]
                                          Run a local command (e.g. DB migration, dev server) with the
                                          stack's resolved outputs and keychain secrets in its env`,
  },
  {
    command: "graph",
    usage: `  freeweave graph [--env <name>] [--live] [--open] [--format html|mermaid] [-o file]
                                          See the stack as provider clusters with its wiring`,
  },
  {
    command: "dashboard",
    usage: `  freeweave dashboard [--env <name>] [--port 8081] [-f stack.yaml]
                                          A local page (127.0.0.1 only, per-run token) to add, wire and edit
                                          components in stack.yaml, see placement and usage, and run up`,
  },
  {
    command: "watch",
    usage: `  freeweave watch [--once] [--health] [--interval <min>] [--webhook <url>] [--no-metrics]
                                          Log usage, forecast limits, probe uptime (--health) and alert before limits or idle pauses hit`,
  },
  {
    command: "backup",
    usage: `  freeweave backup [component] [-f stack.yaml] [--out <file>] [--schema s1,s2]
                                          Create an encrypted Postgres backup (restore: backup restore <component> <file>)`,
  },
  {
    command: "ci",
    usage: `  freeweave ci init [--deploy] [--watch] [--backup] [--force]
                                          Generate GitHub Actions workflows for deploy, quota watch and DB backups`,
  },
  {
    command: "relocate",
    usage: `  freeweave relocate <component> --to <provider> [--env <name>] [--offline] [--no-dns] [--apply]
                                          Plan (dry run) or move a deployed component to another provider
                                          (Postgres data is copied with pg_dump/pg_restore)
  freeweave relocate <component> --resume | --rollback | --finish
                                          Continue, undo, or complete a move (--finish deletes the original)`,
  },
  {
    command: "mesh",
    usage: `  freeweave mesh status [-f stack.yaml] [--env <name>]
                                          Probe every internal backend: is it closed, and does it accept its callers?
  freeweave mesh rotate <edge | --all> [--apply] [--finish | --rollback] [--env <name>]
                                          Zero-downtime mesh key rotation (two-phase by default, or --apply end-to-end)`,
  },
  {
    command: "logs",
    usage: `  freeweave logs <component> [--since 15m] [--limit 100] [--level all|error]
                                          Read recent scrubbed runtime logs for a deployed component`,
  },
  {
    command: "health",
    usage: `  freeweave health [-f stack.yaml] [--no-probe]
                                          Check deployed resource existence, public https:// endpoints and mesh links`,
  },
  {
    command: "doctor",
    usage: `  freeweave doctor                        Check ToS reviews, unverified limits and spend guards`,
  },
  {
    command: "mcp",
    usage: `  freeweave mcp                           Serve FreeWeave tools (detect, plan, status, up, logs, health, graph, relocate, down, doctor) over stdio`,
  },
];

const BY_COMMAND = new Map(ENTRIES.map((e) => [e.command, e.usage]));

export const HELP = `freeweave — weave free-tier cloud services into one stack

Usage:
${ENTRIES.map((e) => e.usage).join("\n")}
  freeweave --version                     Print the version
`;

/** All known top-level CLI subcommands. */
export const COMMANDS: readonly string[] = ENTRIES.map((e) => e.command);

/**
 * True when `--help` or `-h` appears in `args` before any `--` end-of-options separator
 * (so `freeweave run -- cmd --help` passes `--help` through to `cmd`).
 */
export function wantsHelp(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--") return false;
    if (arg === "--help" || arg === "-h") return true;
  }
  return false;
}

/** Usage text for a single subcommand, or null if unknown. */
export function commandHelp(command: string): string | null {
  const usage = BY_COMMAND.get(command);
  return usage ? `Usage:\n${usage}\n` : null;
}
