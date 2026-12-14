import { generateKeyPairSync } from "node:crypto";
import type { ComponentSpec, FetchLike } from "@freeweave/core";
import { describe, expect, it } from "vitest";
import { createCloudRunAdapter } from "./adapter.js";
import { APIS, PERMISSIONS, PROJECT_ROLES, ROLE_WHY, roleFor, setupGuide } from "./permissions.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEY = {
  type: "service_account",
  project_id: "trudy-prod",
  private_key_id: "kid1",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  client_email: "freeweave-deployer@trudy-prod.iam.gserviceaccount.com",
};
const cred = { provider: "cloudrun", token: JSON.stringify(KEY), accountId: "0123AB-CDEF45-678901" };
const RUNTIME = "freeweave-runtime@trudy-prod.iam.gserviceaccount.com";

const backend = (schedules = 0) =>
  ({ layer: "backend", runtime: "docker", path: "./api", schedules: Array.from({ length: schedules }, () => ({ cron: "* * * * *", path: "/t" })) }) as unknown as ComponentSpec;

interface Project {
  /** Permissions granted on the project. */
  granted: string[];
  /** Granted on freeweave-runtime; null = the account doesn't exist. */
  runtime?: string[] | null;
  self?: string[];
  off?: string[];
}

/** testIamPermissions answers with the asked permissions that are granted, like Google does. */
function project(p: Project) {
  const asked: Record<string, string[]> = {};
  const fetch: FetchLike = async (url, init) => {
    const body = typeof init.body === "string" && init.headers["Content-Type"] === "application/json" ? (JSON.parse(init.body) as { permissions?: string[] }) : {};
    const reply = (json: unknown, status = 200) => ({ ok: status < 400, status, json: async () => json });
    if (url === "https://oauth2.googleapis.com/token") return reply({ access_token: "fake-access", expires_in: 3599 });
    if (url.includes("services:batchGet")) {
      const names = new URL(url).searchParams.getAll("names");
      return reply({ services: names.map((name) => ({ name, state: (p.off ?? []).some((id) => name.endsWith(`/${id}`)) ? "DISABLED" : "ENABLED" })) });
    }
    const answer = (have: string[]) => reply({ permissions: (body.permissions ?? []).filter((x) => have.includes(x)) });
    if (url === "https://cloudresourcemanager.googleapis.com/v1/projects/trudy-prod:testIamPermissions") {
      asked.project = body.permissions ?? [];
      return answer(p.granted);
    }
    if (url.includes(`/serviceAccounts/${RUNTIME}:testIamPermissions`)) {
      if (p.runtime === null) return reply({ error: { code: 404, message: "Unknown service account", status: "NOT_FOUND" } }, 404);
      return answer(p.runtime ?? []);
    }
    if (url.includes(`/serviceAccounts/${KEY.client_email}:testIamPermissions`)) return answer(p.self ?? []);
    return reply({ error: { code: 404, message: `no route for ${url}` } }, 404);
  };
  return { adapter: createCloudRunAdapter({ fetch, now: () => new Date("2026-12-12T00:00:00Z") }), asked };
}

const projectPerms = (filter: (p: (typeof PERMISSIONS)[number]) => boolean = () => true) =>
  PERMISSIONS.filter((p) => (p.on ?? "project") === "project" && filter(p)).map((p) => p.permission);

describe("cloudrun setup script", () => {
  it("grants exactly the roles the adapter's calls need, and no admin roles it can do without", () => {
    expect(PROJECT_ROLES).toEqual([
      "roles/browser",
      "roles/serviceusage.serviceUsageConsumer",
      "roles/run.admin",
      "roles/cloudbuild.builds.editor",
      "roles/logging.logWriter",
      "roles/artifactregistry.admin",
      "roles/storage.admin",
      "roles/cloudscheduler.admin",
      "roles/monitoring.viewer",
    ]);
    expect(Object.keys(ROLE_WHY).sort()).toEqual([...PROJECT_ROLES].sort());
    const { script } = setupGuide({ project: "trudy-prod" });
    for (const role of PROJECT_ROLES) expect(script).toContain(`grant ${role}`);
    // Under set -e a failed grant stops the script: nothing hides it behind `&&`.
    expect(script).not.toMatch(/--quiet >\/dev\/null &&/);
    expect(script).not.toMatch(/serviceUsageAdmin|serviceAccountAdmin|roles\/owner|roles\/editor/);
    // Service Account User on the two accounts only, never on the project.
    expect(script).not.toMatch(/projects add-iam-policy-binding[^\n]*serviceAccountUser/);
    expect(script).toContain('for SA in "$RUNTIME" "$DEPLOYER"');
    expect(script).toContain(`gcloud services enable ${APIS.join(" ")}`);
    expect(script).toContain('PROJECT="${PROJECT:-trudy-prod}"');
  });

  it("falls back to impersonation instead of lifting an organization policy that blocks keys", () => {
    const { script, steps } = setupGuide({});
    expect(script).toContain('PROJECT="${PROJECT:-$(gcloud config get-value project 2>/dev/null)}"');
    expect(script).toContain('KEYLESS="${KEYLESS:-0}"');
    expect(script).toMatch(/if \[ "\$KEYLESS" != 1 \] && gcloud iam service-accounts keys create/);
    expect(script).toContain("roles/iam.serviceAccountTokenCreator");
    expect(script).toContain("gcloud auth application-default login --impersonate-service-account $DEPLOYER");
    expect(script).not.toMatch(/org-policies (disable|delete|reset)|disableServiceAccountKeyCreation[^\n]*--/);
    expect(setupGuide({ keyless: true }).script).toContain('KEYLESS="${KEYLESS:-1}"');
    expect(steps.join("\n")).toMatch(/plan --live/);
  });

  it("names the role for a permission in a Google error", () => {
    expect(roleFor("Permission 'run.services.setIamPolicy' denied on resource")?.role).toBe("roles/run.admin");
    expect(roleFor("Caller does not have required permission serviceusage.services.use")?.role).toBe("roles/serviceusage.serviceUsageConsumer");
    expect(roleFor("something else")).toBeUndefined();
  });
});

describe("cloudrun preflight", () => {
  it("passes a deployer the setup script made", async () => {
    const { adapter, asked } = project({
      granted: projectPerms((p) => !p.when),
      runtime: ["iam.serviceAccounts.get", "iam.serviceAccounts.actAs"],
      self: ["iam.serviceAccounts.actAs"],
    });
    const report = await adapter.preflight!(cred, [backend(1)]);
    expect(report).toEqual({ provider: "cloudrun", gaps: [], fix: [], notes: [] });
    expect(asked.project).toContain("serviceusage.services.use");
  });

  it("names the exact role for each missing permission, and the command that grants it", async () => {
    const { adapter } = project({
      granted: projectPerms((p) => !p.when && p.role !== "roles/serviceusage.serviceUsageConsumer" && p.role !== "roles/monitoring.viewer"),
      runtime: ["iam.serviceAccounts.get", "iam.serviceAccounts.actAs"],
      self: [],
    });
    const report = await adapter.preflight!(cred, [backend()]);
    expect(report.gaps).toEqual([
      { permission: "serviceusage.services.get", grant: "roles/serviceusage.serviceUsageConsumer", why: "check which APIs are enabled", impact: "deploy" },
      { permission: "serviceusage.services.use", grant: "roles/serviceusage.serviceUsageConsumer", why: "call the project's APIs as the deployer", impact: "deploy" },
      { permission: "monitoring.timeSeries.list", grant: "roles/monitoring.viewer", why: "read CPU, memory, requests and egress this month", impact: "usage" },
      { permission: "iam.serviceAccounts.actAs", grant: `roles/iam.serviceAccountUser on ${KEY.client_email}`, why: "run Cloud Build as the deployer itself", impact: "deploy" },
    ]);
    expect(report.fix).toEqual([
      `gcloud projects add-iam-policy-binding trudy-prod --member serviceAccount:${KEY.client_email} --role roles/serviceusage.serviceUsageConsumer --condition None`,
      `gcloud projects add-iam-policy-binding trudy-prod --member serviceAccount:${KEY.client_email} --role roles/monitoring.viewer --condition None`,
      `gcloud iam service-accounts add-iam-policy-binding ${KEY.client_email} --project trudy-prod --member serviceAccount:${KEY.client_email} --role roles/iam.serviceAccountUser`,
    ]);
  });

  it("asks for Cloud Scheduler writes only when a backend has schedules", async () => {
    const granted = projectPerms((p) => !p.when && !["cloudscheduler.jobs.create", "cloudscheduler.jobs.update", "cloudscheduler.jobs.delete"].includes(p.permission));
    const sas = { runtime: ["iam.serviceAccounts.get", "iam.serviceAccounts.actAs"], self: ["iam.serviceAccounts.actAs"] };
    expect((await project({ granted, ...sas }).adapter.preflight!(cred, [backend(0)])).gaps).toEqual([]);
    const gaps = (await project({ granted, ...sas }).adapter.preflight!(cred, [backend(2)])).gaps;
    expect(gaps.map((g) => `${g.permission} ${g.grant}`)).toEqual([
      "cloudscheduler.jobs.create roles/cloudscheduler.admin",
      "cloudscheduler.jobs.update roles/cloudscheduler.admin",
      "cloudscheduler.jobs.delete roles/cloudscheduler.admin",
    ]);
  });

  it("prefers enabling the APIs and creating the runtime account over granting admin roles", async () => {
    const { adapter } = project({ granted: projectPerms((p) => !p.when), runtime: null, self: ["iam.serviceAccounts.actAs"], off: ["run.googleapis.com", "cloudbilling.googleapis.com"] });
    const report = await adapter.preflight!(cred, [backend()]);
    expect(report.gaps.map((g) => g.permission)).toEqual(["serviceusage.services.enable", "iam.serviceAccounts.create", "iam.serviceAccounts.get", "iam.serviceAccounts.actAs"]);
    expect(report.fix).toEqual([
      "gcloud services enable cloudbilling.googleapis.com run.googleapis.com --project trudy-prod",
      'gcloud iam service-accounts create freeweave-runtime --project trudy-prod --display-name "FreeWeave Cloud Run runtime (no roles)"',
      `gcloud iam service-accounts add-iam-policy-binding ${RUNTIME} --project trudy-prod --member serviceAccount:${KEY.client_email} --role roles/iam.serviceAccountUser`,
    ]);
  });

  it("counts a project-wide grant for the service accounts too", async () => {
    const { adapter } = project({ granted: [...projectPerms((p) => !p.when), "iam.serviceAccounts.get", "iam.serviceAccounts.actAs"], runtime: [], self: [] });
    expect((await adapter.preflight!(cred, [backend()])).gaps).toEqual([]);
  });

  it("says when permissions can't be checked yet", async () => {
    const { adapter } = project({ granted: [], off: ["cloudresourcemanager.googleapis.com"] });
    const report = await adapter.preflight!(cred, [backend()]);
    expect(report.gaps).toEqual([]);
    expect(report.fix).toEqual(["gcloud services enable cloudresourcemanager.googleapis.com --project trudy-prod"]);
    expect(report.notes[0]).toMatch(/can't be checked until cloudresourcemanager/);
  });
});

describe("cloudrun 403s", () => {
  it("say which role grants the denied permission", async () => {
    const fetch: FetchLike = async (url) =>
      url === "https://oauth2.googleapis.com/token"
        ? { ok: true, status: 200, json: async () => ({ access_token: "fake-access", expires_in: 3599 }) }
        : { ok: false, status: 403, json: async () => ({ error: { code: 403, message: "Permission 'resourcemanager.projects.get' denied on resource", status: "PERMISSION_DENIED" } }) };
    await expect(createCloudRunAdapter({ fetch }).verify(cred)).rejects.toThrow(
      /--role roles\/browser --condition None\. `freeweave plan --live` lists every missing role/,
    );
  });
});
