import type { FetchLike } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { createCloudRunAdapter } from "./adapter.js";
import { parseKey } from "./google.js";

const DEPLOYER = "freeweave-deployer@trudy-prod.iam.gserviceaccount.com";
const IMPERSONATE = `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${DEPLOYER}:generateAccessToken`;
// Built at runtime: nothing in the repository looks like a real credential.
const REFRESH = ["refresh", "for", "tests"].join("-");
const SECRET = ["client", "secret", "for", "tests"].join("-");

const impersonated = {
  type: "impersonated_service_account",
  delegates: [],
  service_account_impersonation_url: IMPERSONATE,
  source_credentials: { type: "authorized_user", client_id: "123.apps.example", client_secret: SECRET, refresh_token: REFRESH },
};

const federated = (credential_source: Record<string, unknown>) => ({
  type: "external_account",
  audience: "//iam.googleapis.com/projects/42/locations/global/workloadIdentityPools/ci/providers/github",
  subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
  token_url: "https://sts.googleapis.com/v1/token",
  service_account_impersonation_url: IMPERSONATE,
  credential_source,
});

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

function google(routes: Record<string, unknown>) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: typeof init.body === "string" ? init.body : undefined });
    const key = Object.keys(routes).find((k) => url.startsWith(k));
    const json = key ? routes[key] : { error: { code: 404, message: "no route" } };
    return { ok: !!key, status: key ? 200 : 404, json: async () => json };
  };
  return { fetch, calls };
}

const billing = { "https://cloudbilling.googleapis.com/": { billingAccountName: "billingAccounts/0123AB-CDEF45-678901", billingEnabled: true } };
const minted = { [IMPERSONATE]: { accessToken: "fake-deployer-access", expireTime: "2026-12-12T04:00:00Z" } };
const now = () => new Date("2026-12-12T03:00:00Z");

describe("cloudrun keyless credentials", () => {
  it("impersonates the deployer with the user's gcloud login", async () => {
    const { fetch, calls } = google({ "https://oauth2.googleapis.com/token": { access_token: "fake-user-access", expires_in: 3599 }, ...minted, ...billing });
    const adapter = createCloudRunAdapter({ fetch, now });
    const id = await adapter.verify({ provider: "cloudrun", token: JSON.stringify(impersonated) });
    expect(id).toEqual({ provider: "cloudrun", accountId: "0123AB-CDEF45-678901", label: `trudy-prod (${DEPLOYER})` });
    const form = new URLSearchParams(calls[0]!.body);
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(form.get("refresh_token")).toBe(REFRESH);
    expect(calls[1]).toMatchObject({ url: IMPERSONATE, method: "POST", headers: { Authorization: "Bearer fake-user-access" } });
    expect(JSON.parse(calls[1]!.body!)).toEqual({ scope: ["https://www.googleapis.com/auth/cloud-platform"], lifetime: "3600s" });
    expect(calls[2]!.headers.Authorization).toBe("Bearer fake-deployer-access");
    // The minted token is cached until it nearly expires.
    await adapter.verify({ provider: "cloudrun", token: JSON.stringify(impersonated) });
    expect(calls.filter((c) => c.url === IMPERSONATE)).toHaveLength(1);
  });

  it("exchanges a CI's OIDC token from a URL (Workload Identity Federation)", async () => {
    const oidc = "https://ci.example/token?audience=x";
    const { fetch, calls } = google({ [oidc]: { value: "eyJ.ci.jwt" }, "https://sts.googleapis.com/v1/token": { access_token: "sts.token", expires_in: 3600 }, ...minted, ...billing });
    const cfg = federated({ url: oidc, headers: { Authorization: "Bearer ci-request" }, format: { type: "json", subject_token_field_name: "value" } });
    await createCloudRunAdapter({ fetch, now }).verify({ provider: "cloudrun", token: JSON.stringify(cfg) });
    expect(calls[0]).toMatchObject({ url: oidc, method: "GET", headers: { Authorization: "Bearer ci-request" } });
    const sts = new URLSearchParams(calls[1]!.body);
    expect(sts.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:token-exchange");
    expect(sts.get("subject_token")).toBe("eyJ.ci.jwt");
    expect(sts.get("audience")).toBe(cfg.audience);
    expect(calls[2]!.headers.Authorization).toBe("Bearer sts.token");
  });

  it("reads the OIDC token from a file", async () => {
    const { fetch, calls } = google({ "https://sts.googleapis.com/v1/token": { access_token: "sts.token" }, ...minted, ...billing });
    const files: string[] = [];
    const readFile = async (p: string) => {
      files.push(p);
      return new TextEncoder().encode("eyJ.file.jwt\n");
    };
    await createCloudRunAdapter({ fetch, now, readFile }).verify({ provider: "cloudrun", token: JSON.stringify(federated({ file: "/var/run/oidc/token" })) });
    expect(files).toEqual(["/var/run/oidc/token"]);
    expect(new URLSearchParams(calls[0]!.body).get("subject_token")).toBe("eyJ.file.jwt");
  });

  it("says what to grant when impersonation is refused", async () => {
    const fetch: FetchLike = async (url) =>
      url === IMPERSONATE
        ? { ok: false, status: 403, json: async () => ({ error: { code: 403, message: "Permission 'iam.serviceAccounts.getAccessToken' denied" } }) }
        : { ok: true, status: 200, json: async () => ({ access_token: "fake-user-access" }) };
    await expect(createCloudRunAdapter({ fetch, now }).verify({ provider: "cloudrun", token: JSON.stringify(impersonated) })).rejects.toThrow(
      /Service Account Token Creator/,
    );
  });

  it("takes the project from the deployer's address and refuses what it can't use", () => {
    expect(parseKey(JSON.stringify(impersonated))).toMatchObject({ project_id: "trudy-prod", client_email: DEPLOYER });
    expect(parseKey(JSON.stringify({ ...impersonated, project_id: "other" })).project_id).toBe("other");
    const noImpersonation = { ...federated({ file: "/t" }), service_account_impersonation_url: undefined };
    expect(() => parseKey(JSON.stringify(noImpersonation))).toThrow(/service_account_impersonation_url/);
    expect(() => parseKey(JSON.stringify(federated({ environment_id: "aws1" })))).toThrow(/AWS or a program/);
    const compute = IMPERSONATE.replace(DEPLOYER, "123-compute@developer.gserviceaccount.com");
    expect(() => parseKey(JSON.stringify({ ...impersonated, service_account_impersonation_url: compute }))).toThrow(/add "project_id"/);
  });
});
