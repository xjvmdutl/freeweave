import { existsSync } from "node:fs";
import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCb, type ScryptOptions } from "node:crypto";
import { normalizeEnv } from "@freeweave/core";
import { masterKeyName } from "./mesh.js";
import type { SecretStore } from "./secrets.js";
import { saveState, statePath, type State } from "./state.js";
import { secretKey } from "./up.js";
import { userSecretKey } from "./userenv.js";

/**
 * A project's secrets, carried between machines and into CI by `freeweave secrets export / import` and
 * `FREEWEAVE_SECRETS`. Encrypted with a passphrase: scrypt derives a 256-bit key, AES-256-GCM seals the
 * JSON. The whole bundle is one line, so it fits in a GitHub Actions secret.
 *
 * Format: `freeweave-secrets.v1.<log2 N>.<salt>.<iv>.<ciphertext + tag>`, each part base64url.
 */
export interface SecretBundle {
  v: 1;
  project: string;
  /** Named environment this bundle belongs to (omitted for the default environment). */
  env?: string;
  createdAt: string;
  /** Keychain key → value: provider tokens, `secret:`, `output:` and `master:` entries. */
  entries: Record<string, string>;
  /** state.json as it was (it holds no secrets), so CI and a new machine know what was deployed. */
  state: State;
}

const PREFIX = "freeweave-secrets.v1";
/** scrypt N = 2^17, r = 8, p = 1: about 128 MiB and a fraction of a second. */
export const DEFAULT_COST = 17;
export const MIN_PASSPHRASE = 12;

export class BundleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BundleError";
  }
}

function deriveKey(passphrase: string, salt: Buffer, cost: number): Promise<Buffer> {
  const N = 2 ** cost;
  const options: ScryptOptions = { N, r: 8, p: 1, maxmem: 256 * N * 8 };
  return new Promise((resolve, reject) =>
    scryptCb(passphrase.normalize("NFKC"), salt, 32, options, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

export async function sealBundle(bundle: SecretBundle, passphrase: string, cost = DEFAULT_COST): Promise<string> {
  if (passphrase.length < MIN_PASSPHRASE) throw new BundleError(`The passphrase needs at least ${MIN_PASSPHRASE} characters.`);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await deriveKey(passphrase, salt, cost);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`${PREFIX}.${cost}`));
  const body = Buffer.concat([cipher.update(JSON.stringify(bundle), "utf8"), cipher.final(), cipher.getAuthTag()]);
  return [PREFIX, String(cost), salt.toString("base64url"), iv.toString("base64url"), body.toString("base64url")].join(".");
}

export async function openBundle(sealed: string, passphrase: string): Promise<SecretBundle> {
  const parts = sealed.trim().split(".");
  if (parts.length !== 6 || `${parts[0]}.${parts[1]}` !== PREFIX) {
    throw new BundleError("This isn't a FreeWeave secrets bundle (made by `freeweave secrets export`).");
  }
  const cost = Number(parts[2]);
  // A tampered cost could make scrypt eat the machine's memory; GCM catches any other change.
  if (!Number.isInteger(cost) || cost < 10 || cost > 20) throw new BundleError("The bundle is damaged.");
  const [salt, iv, body] = parts.slice(3).map((p) => Buffer.from(p, "base64url")) as [Buffer, Buffer, Buffer];
  if (iv.length !== 12 || body.length < 17) throw new BundleError("The bundle is damaged.");
  const key = await deriveKey(passphrase, salt, cost);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(`${PREFIX}.${cost}`));
  decipher.setAuthTag(body.subarray(body.length - 16));
  let json: string;
  try {
    json = Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]).toString("utf8");
  } catch {
    throw new BundleError("Wrong passphrase, or the bundle was changed.");
  }
  const parsed = JSON.parse(json) as SecretBundle;
  if (parsed.v !== 1 || typeof parsed.project !== "string" || typeof parsed.entries !== "object") {
    throw new BundleError("The bundle is damaged.");
  }
  return parsed;
}

export type EntryKind = "provider token" | "user" | "output" | "master";

export interface BundleEntryInfo {
  key: string;
  kind: EntryKind;
  /** Provider id, secret name or component, for display. */
  name: string;
}

/** Every keychain entry the project's state knows about, whether or not it holds a value. */
export function projectEntries(
  project: string,
  state: State,
  opts: { tokens: boolean; env?: string; sharedSecrets?: readonly string[] },
): BundleEntryInfo[] {
  const cleanEnv = normalizeEnv(opts.env);
  const out: BundleEntryInfo[] = [];
  if (opts.tokens) for (const p of Object.keys(state.accounts).sort()) out.push({ key: p, kind: "provider token", name: p });
  const envSecretNames = new Set(state.secrets ?? []);
  for (const n of [...envSecretNames].sort()) out.push({ key: userSecretKey(project, n, cleanEnv), kind: "user", name: n });
  if (cleanEnv && opts.sharedSecrets?.length) {
    for (const n of [...new Set(opts.sharedSecrets)].sort()) {
      if (!envSecretNames.has(n)) out.push({ key: userSecretKey(project, n), kind: "user", name: n });
    }
  }
  for (const c of Object.keys(state.resources).sort()) out.push({ key: secretKey(project, c, cleanEnv), kind: "output", name: c });
  out.push({ key: masterKeyName(project, cleanEnv), kind: "master", name: "master" });
  return out;
}

/** Reads the project's entries from the store. Entries with no value are left out. */
export async function collectBundle(
  project: string,
  state: State,
  store: SecretStore,
  opts: { tokens: boolean; env?: string; sharedSecrets?: readonly string[]; now?: Date },
): Promise<{ bundle: SecretBundle; included: BundleEntryInfo[] }> {
  const cleanEnv = normalizeEnv(opts.env);
  const entries: Record<string, string> = {};
  const included: BundleEntryInfo[] = [];
  for (const info of projectEntries(project, state, opts)) {
    const value = await store.get(info.key);
    if (value === null) continue;
    entries[info.key] = value;
    included.push(info);
  }
  return {
    bundle: {
      v: 1,
      project,
      ...(cleanEnv ? { env: cleanEnv } : {}),
      createdAt: (opts.now ?? new Date()).toISOString(),
      entries,
      state,
    },
    included,
  };
}

/** Which project a keychain key in a bundle belongs to, or null for a provider token (shared by projects). */
export function entryProject(key: string): string | null {
  const m = key.match(/^(?:secret|output|master):([^/]+)/);
  return m ? m[1]! : null;
}

/** `up` and `relocate` write and delete this to check the store works; it is never a real secret. */
const isProbe = (key: string) => key.endsWith("/__probe__");

/**
 * The store CI uses when `FREEWEAVE_SECRETS` is set: reads come from the bundle, writes stay in memory
 * for this run only. `changed` lists the entries a run created or changed, which nothing will remember.
 */
export class BundleStore implements SecretStore {
  readonly ephemeral = true;
  readonly changed = new Set<string>();
  private readonly map: Map<string, string>;

  constructor(entries: Record<string, string>) {
    this.map = new Map(Object.entries(entries));
  }

  async get(key: string) {
    return this.map.get(key) ?? null;
  }
  async set(key: string, value: string) {
    if (this.map.get(key) !== value && !isProbe(key)) this.changed.add(key);
    this.map.set(key, value);
  }
  async delete(key: string) {
    const had = this.map.delete(key);
    if (had && !isProbe(key)) this.changed.add(key);
    return had;
  }
}

export const BUNDLE_ENV = "FREEWEAVE_SECRETS";

/**
 * The store commands use: the OS keychain, or, when `FREEWEAVE_SECRETS` is set (CI), the bundle in it,
 * opened with `FREEWEAVE_SECRETS_PASSPHRASE`. In that case a directory with no state.json gets the
 * bundle's, so a fresh checkout knows what was deployed.
 */
export async function storeFromEnv(
  env: NodeJS.ProcessEnv,
  cwd: string,
  keychain: () => SecretStore,
  envName?: string,
): Promise<SecretStore> {
  const sealed = env[BUNDLE_ENV];
  if (!sealed) return keychain();
  const passphrase = env.FREEWEAVE_SECRETS_PASSPHRASE;
  if (!passphrase) throw new BundleError(`${BUNDLE_ENV} is set but FREEWEAVE_SECRETS_PASSPHRASE isn't: the bundle can't be opened.`);
  const bundle = await openBundle(sealed, passphrase);
  const targetEnv = normalizeEnv(bundle.env ?? envName);
  if (!existsSync(statePath(cwd, targetEnv))) saveState(cwd, { ...bundle.state, project: bundle.project }, targetEnv);
  return new BundleStore(bundle.entries);
}
