/**
 * API tokens live in the OS keychain (macOS Keychain, Windows Credential Manager,
 * Linux Secret Service) — never in a file. For CI, set FREEWEAVE_<PROVIDER>_TOKEN.
 */

export const SERVICE = "freeweave";

export interface SecretStore {
  get(provider: string): Promise<string | null>;
  set(provider: string, token: string): Promise<void>;
  delete(provider: string): Promise<boolean>;
  /** True when nothing written here outlives the run (CI reading `FREEWEAVE_SECRETS`). */
  readonly ephemeral?: boolean;
}

export class KeychainUnavailableError extends Error {
  constructor(cause: unknown, provider: string) {
    super(
      `The OS keychain is not available (${cause instanceof Error ? cause.message : String(cause)}). ` +
        (provider.startsWith("output:")
          ? "Deploy outputs such as database passwords can only be stored in the keychain."
          : provider.startsWith("master:")
            ? "The mesh master key can only be stored in the keychain."
          : `Set the token in an environment variable instead: ${envVarFor(provider)}.`),
    );
    this.name = "KeychainUnavailableError";
  }
}

/** OS keychain via @napi-rs/keyring, loaded lazily so a missing native binary gives a clear error. */
export class KeychainStore implements SecretStore {
  private async entry(provider: string) {
    try {
      const { AsyncEntry } = await import("@napi-rs/keyring");
      return new AsyncEntry(SERVICE, provider);
    } catch (e) {
      throw new KeychainUnavailableError(e, provider);
    }
  }

  async get(provider: string): Promise<string | null> {
    try {
      return (await (await this.entry(provider)).getPassword()) ?? null;
    } catch (e) {
      if (e instanceof KeychainUnavailableError) throw e;
      throw new KeychainUnavailableError(e, provider);
    }
  }

  async set(provider: string, token: string): Promise<void> {
    try {
      await (await this.entry(provider)).setPassword(token);
    } catch (e) {
      if (e instanceof KeychainUnavailableError) throw e;
      throw new KeychainUnavailableError(e, provider);
    }
  }

  async delete(provider: string): Promise<boolean> {
    try {
      return await (await this.entry(provider)).deletePassword();
    } catch (e) {
      if (e instanceof KeychainUnavailableError) throw e;
      throw new KeychainUnavailableError(e, provider);
    }
  }
}

/** In-memory store for tests. */
export class MemoryStore implements SecretStore {
  private readonly map = new Map<string, string>();
  async get(provider: string) {
    return this.map.get(provider) ?? null;
  }
  async set(provider: string, token: string) {
    this.map.set(provider, token);
  }
  async delete(provider: string) {
    return this.map.delete(provider);
  }
}

export const envVarFor = (provider: string) => `FREEWEAVE_${provider.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_TOKEN`;

export type TokenSource = "env" | "keychain";

/** Environment variable first (CI), then the keychain. */
export async function resolveToken(
  provider: string,
  store: SecretStore,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ token: string; source: TokenSource } | null> {
  const fromEnv = env[envVarFor(provider)];
  if (fromEnv) return { token: fromEnv, source: "env" };
  const fromStore = await store.get(provider);
  return fromStore ? { token: fromStore, source: "keychain" } : null;
}

/** Mask a token for display: first 4 characters only. */
export const mask = (token: string) => (token.length <= 8 ? "****" : `${token.slice(0, 4)}…`);
