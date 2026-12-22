import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as util from "node:util";
import { ENV_SOURCE, normalizeEnv, referencedOutputs, type Stack } from "@freeweave/core";
import type { SecretStore } from "./secrets.js";

/** Where a `${env.NAME}` value came from. The value itself is never shown. */
export type EnvSource = "shell" | "keychain" | "keychain (shared)" | ".env" | `.env.${string}`;

/** Keychain entry for a value set with `freeweave secrets set` (optionally scoped by environment). */
export const userSecretKey = (project: string, name: string, env?: string) => {
  const clean = normalizeEnv(env);
  return clean ? `secret:${project}/${clean}/${name}` : `secret:${project}/${name}`;
};

export const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** NAME → components whose env or schedule headers read `${env.NAME}`, in stack order. */
export function envReferences(stack: Stack): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [component, spec] of Object.entries(stack.components)) {
    const values = [
      ...Object.values(spec.env),
      ...(spec.layer === "backend" ? spec.schedules.flatMap((s) => Object.values(s.headers)) : []),
    ];
    for (const value of values) {
      for (const ref of referencedOutputs(value)) {
        if (ref.component !== ENV_SOURCE) continue;
        const users = out.get(ref.output) ?? [];
        if (!users.includes(component)) users.push(component);
        out.set(ref.output, users);
      }
    }
  }
  return out;
}

export interface UserEnv {
  /** Everything `${env.NAME}` can read: the shell over the keychain over .env. */
  values: Record<string, string | undefined>;
  /** For each name the stack references: where its value comes from, or null if nowhere. */
  sources: Map<string, EnvSource | null>;
}

/**
 * Values for `${env.NAME}`, looked up in this order: the environment the command runs in (CI, one-off
 * overrides), the keychain (`freeweave secrets set`), then a .env next to stack.yaml. The keychain beats
 * .env so a stale file can't shadow a value set on purpose. Only names the stack references are read
 * from the keychain. Never logged; the executor passes every one as a secret.
 */
export async function resolveUserEnv(
  stack: Stack,
  baseDir: string,
  env: Readonly<Record<string, string | undefined>>,
  store: SecretStore,
  envName?: string,
): Promise<UserEnv> {
  const cleanEnv = normalizeEnv(envName);
  const file = join(baseDir, ".env");
  const fromFile = existsSync(file) ? parseDotenv(readFileSync(file, "utf8")) : {};
  const envFile = cleanEnv ? join(baseDir, `.env.${cleanEnv}`) : null;
  const fromEnvFile = envFile && existsSync(envFile) ? parseDotenv(readFileSync(envFile, "utf8")) : {};
  const fromKeychain: Record<string, string> = {};
  const sources = new Map<string, EnvSource | null>();
  for (const name of envReferences(stack).keys()) {
    if (env[name] !== undefined) {
      sources.set(name, "shell");
      continue;
    }
    if (cleanEnv) {
      const envSaved = await store.get(userSecretKey(stack.project, name, cleanEnv)).catch(() => null);
      if (envSaved !== null) {
        fromKeychain[name] = envSaved;
        sources.set(name, "keychain");
        continue;
      }
    }
    const saved = await store.get(userSecretKey(stack.project, name)).catch(() => null);
    if (saved !== null) {
      fromKeychain[name] = saved;
      sources.set(name, cleanEnv ? "keychain (shared)" : "keychain");
    } else if (cleanEnv && name in fromEnvFile) {
      sources.set(name, `.env.${cleanEnv}`);
    } else {
      sources.set(name, name in fromFile ? ".env" : null);
    }
  }
  return { values: { ...fromFile, ...fromEnvFile, ...fromKeychain, ...env }, sources };
}

/** The old lookup without the keychain (shell over .env), for callers that have no store. */
export function loadUserEnv(baseDir: string, env: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> {
  const file = join(baseDir, ".env");
  const fromFile = existsSync(file) ? parseDotenv(readFileSync(file, "utf8")) : {};
  return { ...fromFile, ...env };
}

export function parseDotenv(text: string): Record<string, string> {
  const native = (util as { parseEnv?: (s: string) => Record<string, string> }).parseEnv;
  if (native) return native(text);
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2]!;
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, "");
    out[m[1]!] = v;
  }
  return out;
}

const KNOWN_SECRET: [RegExp, string][] = [
  [/\b[sr]k_(live|test)_[A-Za-z0-9]{10,}/, "a Stripe key"],
  [/\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/, "a GitHub token"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/, "a Slack token"],
  [/\bAKIA[0-9A-Z]{16}\b/, "an AWS access key"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, "a Google API key"],
  [/\bsk-(ant-|proj-)?[A-Za-z0-9_-]{20,}/, "an AI provider key"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "a private key"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, "a JWT"],
  [/^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i, "a URL with a password"],
];
const SECRET_KEY_NAME = /(SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|CREDENTIAL|DSN)/i;

/** Looks random: long, from a key-like alphabet, and mixing letters with digits. */
const looksRandom = (v: string) => v.length >= 32 && /^[A-Za-z0-9+/=_-]+$/.test(v) && /[0-9]/.test(v) && /[a-z]/.test(v) && /[A-Z]/.test(v);

/**
 * env values written straight into stack.yaml that look like secrets: they would end up in Git.
 * A value with any `${...}` reference is never flagged.
 */
export function literalSecrets(stack: Stack): { component: string; key: string; why: string }[] {
  const out: { component: string; key: string; why: string }[] = [];
  const check = (component: string, key: string, value: string, matchKey = key) => {
    if (value.includes("${")) return;
    const known = KNOWN_SECRET.find(([re]) => re.test(value));
    const why = known
      ? `looks like ${known[1]}`
      : looksRandom(value)
        ? "looks like a random key"
        : SECRET_KEY_NAME.test(matchKey) && value.length >= 8
          ? "its name says it is secret"
          : null;
    if (why) out.push({ component, key, why });
  };
  for (const [component, spec] of Object.entries(stack.components)) {
    for (const [key, value] of Object.entries(spec.env)) check(component, key, value);
    if (spec.layer === "backend") {
      spec.schedules.forEach((s, i) => {
        for (const [hk, hv] of Object.entries(s.headers)) check(component, `schedules[${i}].headers.${hk}`, hv, hk);
      });
    }
  }
  return out;
}

/**
 * Mask what looks like a credential in a line of text (the password in a URL, known key and token shapes)
 * before it leaves the process for a page. A second guard: nothing should print one in the first place.
 */
export function scrubSecrets(text: string): string {
  let out = text.replace(/\b([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^/\s@]+@/gi, "$1***@");
  for (const [re] of KNOWN_SECRET) {
    if (re.source.startsWith("^")) continue;
    out = out.replace(new RegExp(re.source, "g"), "[redacted]");
  }
  return out;
}
