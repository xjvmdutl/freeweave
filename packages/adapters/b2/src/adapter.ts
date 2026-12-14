import {
  jsonClient,
  NotImplementedError,
  ProviderApiError,
  type AccountIdentity,
  type Credential,
  type FetchLike,
  type ProviderAdapter,
} from "@freeweave/core";
import { meta } from "./meta.js";

export const B2_AUTH_URL = "https://api.backblazeb2.com/b2api/v4/b2_authorize_account";

/** Capabilities the key behind the credential needs. The master application key has them all. */
export const REQUIRED_CAPABILITIES = ["listBuckets", "writeBuckets", "deleteBuckets", "listKeys", "writeKeys", "deleteKeys"] as const;

/** What the bucket's own key may do: read and write objects in that bucket, nothing else. */
export const BUCKET_KEY_CAPABILITIES = ["listBuckets", "listFiles", "readFiles", "writeFiles", "deleteFiles"] as const;

const KEY_HELP =
  `Use KEY_ID:APPLICATION_KEY — a B2 application key (Backblaze console → Application Keys) with ${REQUIRED_CAPABILITIES.join(", ")}, ` +
  "for all buckets; the master application key works too";

interface Authorization {
  accountId: string;
  authorizationToken: string;
  apiInfo: {
    storageApi: {
      apiUrl: string;
      s3ApiUrl: string;
      allowed?: { capabilities?: string[]; buckets?: { id: string; name?: string | null }[] | null };
    };
  };
}
interface Bucket {
  bucketId: string;
  bucketName: string;
}
interface Key {
  applicationKeyId: string;
  applicationKey: string;
}

export interface B2AdapterOptions {
  fetch?: FetchLike;
  /** Suffix for new bucket names, which are global across B2. Defaults to random. */
  suffix?: () => string;
}

/** "KEY_ID:APPLICATION_KEY", trimmed. */
export function parseB2Key(key: string): { keyId: string; applicationKey: string } {
  const i = key.indexOf(":");
  const keyId = i > 0 ? key.slice(0, i).trim() : "";
  const applicationKey = i > 0 ? key.slice(i + 1).trim() : "";
  if (!keyId || !applicationKey) throw new Error(`The B2 key isn't KEY_ID:APPLICATION_KEY. ${KEY_HELP}.`);
  return { keyId, applicationKey };
}

/**
 * Bucket names are global across B2: 6–63 letters, digits and "-", not starting with "b2-".
 * `<resource name>-<suffix>`, with the resource name cut to fit.
 */
export function bucketNameFor(resourceName: string, suffix: string): string {
  const tail = `-${suffix.toLowerCase().replace(/[^a-z0-9]/g, "")}`;
  let base = resourceName.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+/, "");
  if (base.startsWith("b2-")) base = `fw-${base}`;
  base = base.slice(0, 63 - tail.length).replace(/-+$/, "");
  const name = `${base || "freeweave"}${tail}`;
  return name.length >= 6 ? name : `freeweave${tail}`;
}

/** Key names: at most 100 letters, digits and "-". */
export function keyNameFor(bucketName: string): string {
  return `freeweave-${bucketName}`.replace(/[^A-Za-z0-9-]/g, "-").slice(0, 100);
}

/** `https://s3.us-west-004.backblazeb2.com` → `us-west-004`. */
export function regionOf(s3ApiUrl: string): string | undefined {
  return /^https:\/\/s3\.([a-z0-9-]+)\.backblazeb2\.com(?:\/|$)/.exec(s3ApiUrl)?.[1];
}

function randomSuffix(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const isNonEmpty = (e: unknown) => e instanceof ProviderApiError && e.status === 400 && /non.?empty|not empty/i.test(e.detail);
const isGone = (e: unknown) => e instanceof ProviderApiError && (e.status === 404 || (e.status === 400 && /not.*(found|exist)|bad.*id/i.test(e.detail)));

export function createB2Adapter(options: B2AdapterOptions = {}): ProviderAdapter {
  const suffix = options.suffix ?? randomSuffix;

  /** b2_authorize_account, then a client for the account's API host. Native calls send the token as-is, without "Bearer". */
  async function session(cred: Credential) {
    const { keyId, applicationKey } = parseB2Key(cred.token);
    let auth: Authorization;
    try {
      ({ data: auth } = await jsonClient({ provider: "Backblaze B2", baseUrl: B2_AUTH_URL, token: `${keyId}:${applicationKey}`, auth: "basic", fetch: options.fetch }).get<Authorization>(""));
    } catch (e) {
      if (e instanceof ProviderApiError && (e.status === 401 || e.status === 403)) throw new Error(`${e.message}. ${KEY_HELP}.`);
      throw e;
    }
    const api = jsonClient({
      provider: "Backblaze B2",
      baseUrl: `${auth.apiInfo.storageApi.apiUrl}/b2api/v4`,
      token: "",
      headers: { Authorization: auth.authorizationToken },
      fetch: options.fetch,
    });
    return { auth, api };
  }

  function checkCapabilities(auth: Authorization): void {
    const allowed = auth.apiInfo.storageApi.allowed;
    const have = new Set(allowed?.capabilities ?? []);
    const missing = REQUIRED_CAPABILITIES.filter((c) => !have.has(c));
    if (missing.length) throw new Error(`The B2 key is missing ${missing.join(", ")}. ${KEY_HELP}.`);
    if (allowed?.buckets?.length) throw new Error(`The B2 key is restricted to a bucket. ${KEY_HELP}.`);
  }

  return {
    meta,
    implemented: { verify: true, quota: false, deploy: ["storage"] },

    setup: () => ({
      steps: [
        "Open https://secure.backblaze.com/app_keys.htm → Add a New Application Key.",
        "Name it freeweave. Allow access to Bucket(s): All (a key for one bucket can't create buckets). Type of access: Read and Write. Leave the file name prefix and the duration empty.",
        `That key has ${REQUIRED_CAPABILITIES.join(", ")}: each storage component gets its own bucket and a key that can only use that bucket. \`keys add\` checks them.`,
        "keyID and applicationKey are shown once: `freeweave keys add b2`, then paste KEY_ID:APPLICATION_KEY.",
      ],
    }),

    async verify(cred: Credential): Promise<AccountIdentity> {
      const { auth } = await session(cred);
      checkCapabilities(auth);
      const region = regionOf(auth.apiInfo.storageApi.s3ApiUrl);
      return { provider: meta.id, accountId: auth.accountId, label: region ? `B2 ${region}` : undefined };
    },

    // B2 has no API for stored bytes or transaction counts (they show under Caps & Alerts in the web console).
    async quota() {
      throw new NotImplementedError(meta.id, "quota");
    },

    /**
     * A private bucket and an application key that can only read and write that bucket, for S3 clients:
     * the endpoint, region and key id are outputs, the application key is a secret. The account's data
     * region is fixed at sign-up, so the region hint isn't used.
     */
    async deploy(input, cred) {
      if (input.spec.layer !== "storage") throw new Error(`Backblaze B2 only provides storage, not ${input.spec.layer}.`);
      const { auth, api } = await session(cred);
      checkCapabilities(auth);
      const s3 = auth.apiInfo.storageApi.s3ApiUrl;
      const region = regionOf(s3);

      const { data: bucket } = await api.post<Bucket>("/b2_create_bucket", {
        accountId: auth.accountId,
        bucketName: bucketNameFor(input.resourceName, suffix()),
        bucketType: "allPrivate",
      });
      input.log(`B2 bucket ${bucket.bucketName} created${region ? ` (${region})` : ""}`);

      let key: Key;
      try {
        ({ data: key } = await api.post<Key>("/b2_create_key", {
          accountId: auth.accountId,
          capabilities: [...BUCKET_KEY_CAPABILITIES],
          keyName: keyNameFor(bucket.bucketName),
          bucketIds: [bucket.bucketId],
        }));
      } catch (e) {
        await api.post("/b2_delete_bucket", { accountId: auth.accountId, bucketId: bucket.bucketId }).catch(() => undefined);
        throw e;
      }
      input.log(`application key for ${bucket.bucketName} created`);

      return {
        resourceId: `${bucket.bucketId}/${key.applicationKeyId}`,
        outputs: {
          bucket: bucket.bucketName,
          endpoint: s3,
          ...(region ? { region } : {}),
          accessKeyId: key.applicationKeyId,
        },
        secrets: { secretAccessKey: key.applicationKey },
      };
    },

    /**
     * Deletes the bucket, then its key. B2 only deletes empty buckets (no file versions at all); when it
     * still has files the key is kept, so the app can still empty it.
     */
    async destroy(resource, cred) {
      const [bucketId, keyId] = resource.resourceId.split("/");
      const { auth, api } = await session(cred);
      try {
        await api.post("/b2_delete_bucket", { accountId: auth.accountId, bucketId });
      } catch (e) {
        if (isNonEmpty(e)) {
          throw new Error(
            `B2 bucket ${bucketId} still has files (B2 deletes only empty buckets, counting old versions). ` +
              "Delete them first, e.g. with the b2 CLI: b2 rm --recursive --versions b2://<bucket>, then run this again.",
          );
        }
        if (!isGone(e)) throw e;
      }
      if (keyId) {
        await api.post("/b2_delete_key", { applicationKeyId: keyId }).catch((e: unknown) => {
          if (!isGone(e)) throw e;
        });
      }
    },
  };
}
