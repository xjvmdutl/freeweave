import type { PermissionGap, SetupGuide, SetupOptions } from "@freeweave/core";

/**
 * Every Google Cloud permission the adapter's own calls need, and the smallest predefined role that grants it.
 * `keys add cloudrun --setup` and `preflight` both read this table, so the script grants exactly what the code uses.
 * Keep it in step with adapter.ts: a new API call adds its permission here.
 */

export const DEPLOYER_SA = "freeweave-deployer";
export const RUNTIME_SA = "freeweave-runtime";

/** APIs the deploy uses; enabling them is free. */
export const SERVICES = [
  "run.googleapis.com",
  "cloudbuild.googleapis.com",
  "artifactregistry.googleapis.com",
  "storage.googleapis.com",
  "cloudscheduler.googleapis.com",
  "iam.googleapis.com",
  "logging.googleapis.com",
  "monitoring.googleapis.com",
];

/**
 * Every API the key calls: the deploy's, plus Cloud Billing (`verify`), Service Usage (which APIs are on),
 * Resource Manager (`preflight`'s testIamPermissions) and IAM Credentials (keyless tokens).
 */
export const APIS = [
  "cloudbilling.googleapis.com",
  "serviceusage.googleapis.com",
  "cloudresourcemanager.googleapis.com",
  "iamcredentials.googleapis.com",
  ...SERVICES,
];

export interface PermissionNeed {
  permission: string;
  role: string;
  why: string;
  impact: PermissionGap["impact"];
  /**
   * Where the grant goes. "project" (default): a project role. "runtime" / "self": Service Account User on
   * freeweave-runtime / on the deployer itself, not on the whole project (it would let the key act as every
   * service account there, the default Compute one with Editor included).
   */
  on?: "project" | "runtime" | "self";
  /** Needed only then: "apis-off" when an API is still disabled, "no-runtime" when freeweave-runtime doesn't exist. */
  when?: "apis-off" | "no-runtime";
}

export const PERMISSIONS: readonly PermissionNeed[] = [
  { permission: "resourcemanager.projects.get", role: "roles/browser", why: "read the project's billing account (keys add)", impact: "deploy" },
  { permission: "serviceusage.services.get", role: "roles/serviceusage.serviceUsageConsumer", why: "check which APIs are enabled", impact: "deploy" },
  { permission: "serviceusage.services.use", role: "roles/serviceusage.serviceUsageConsumer", why: "call the project's APIs as the deployer", impact: "deploy" },
  { permission: "serviceusage.services.enable", role: "roles/serviceusage.serviceUsageAdmin", why: "enable the APIs that are off", impact: "deploy", when: "apis-off" },
  { permission: "run.services.get", role: "roles/run.admin", why: "read the Cloud Run service", impact: "deploy" },
  { permission: "run.services.create", role: "roles/run.admin", why: "create the Cloud Run service", impact: "deploy" },
  { permission: "run.services.update", role: "roles/run.admin", why: "deploy a new revision", impact: "deploy" },
  { permission: "run.services.delete", role: "roles/run.admin", why: "delete the service (down)", impact: "deploy" },
  { permission: "run.services.getIamPolicy", role: "roles/run.admin", why: "read who may invoke the service", impact: "deploy" },
  { permission: "run.operations.get", role: "roles/run.admin", why: "wait for a deploy to finish", impact: "deploy" },
  { permission: "run.services.setIamPolicy", role: "roles/run.admin", why: "make the service public (allUsers may invoke it)", impact: "deploy" },
  { permission: "cloudbuild.builds.create", role: "roles/cloudbuild.builds.editor", why: "build the image", impact: "deploy" },
  { permission: "cloudbuild.builds.get", role: "roles/cloudbuild.builds.editor", why: "follow the build", impact: "deploy" },
  { permission: "cloudbuild.builds.list", role: "roles/cloudbuild.builds.editor", why: "count this month's build minutes", impact: "usage" },
  { permission: "logging.logEntries.create", role: "roles/logging.logWriter", why: "write build logs (builds run as the deployer)", impact: "deploy" },
  { permission: "artifactregistry.repositories.get", role: "roles/artifactregistry.admin", why: "find the freeweave image repository", impact: "deploy" },
  { permission: "artifactregistry.repositories.create", role: "roles/artifactregistry.admin", why: "create the repository with its cleanup policy", impact: "deploy" },
  { permission: "artifactregistry.repositories.uploadArtifacts", role: "roles/artifactregistry.admin", why: "push the built image", impact: "deploy" },
  { permission: "artifactregistry.versions.delete", role: "roles/artifactregistry.admin", why: "delete old images (0.5 GiB is free)", impact: "deploy" },
  { permission: "artifactregistry.packages.delete", role: "roles/artifactregistry.admin", why: "delete a service's images (down)", impact: "deploy" },
  { permission: "artifactregistry.repositories.list", role: "roles/artifactregistry.admin", why: "measure image storage", impact: "usage" },
  { permission: "storage.buckets.get", role: "roles/storage.admin", why: "find the build-source bucket", impact: "deploy" },
  { permission: "storage.buckets.create", role: "roles/storage.admin", why: "create the build-source bucket with a one-day lifecycle", impact: "deploy" },
  { permission: "storage.objects.create", role: "roles/storage.admin", why: "upload the build context", impact: "deploy" },
  { permission: "storage.objects.get", role: "roles/storage.admin", why: "let the build read the build context", impact: "deploy" },
  { permission: "storage.objects.delete", role: "roles/storage.admin", why: "delete the build context after the build", impact: "deploy" },
  { permission: "cloudscheduler.jobs.list", role: "roles/cloudscheduler.admin", why: "count the 3 free jobs, and find a service's jobs (down)", impact: "deploy" },
  { permission: "cloudscheduler.jobs.create", role: "roles/cloudscheduler.admin", why: "create `schedules` jobs", impact: "deploy" },
  { permission: "cloudscheduler.jobs.update", role: "roles/cloudscheduler.admin", why: "update `schedules` jobs", impact: "deploy" },
  { permission: "cloudscheduler.jobs.delete", role: "roles/cloudscheduler.admin", why: "delete `schedules` jobs", impact: "deploy" },
  { permission: "monitoring.timeSeries.list", role: "roles/monitoring.viewer", why: "read CPU, memory, requests and egress this month", impact: "usage" },
  { permission: "iam.serviceAccounts.create", role: "roles/iam.serviceAccountCreator", why: `create ${RUNTIME_SA}, the account with no roles the service runs as`, impact: "deploy", when: "no-runtime" },
  { permission: "iam.serviceAccounts.get", role: "roles/iam.serviceAccountUser", why: `find ${RUNTIME_SA}`, impact: "deploy", on: "runtime" },
  { permission: "iam.serviceAccounts.actAs", role: "roles/iam.serviceAccountUser", why: `run the service as ${RUNTIME_SA}`, impact: "deploy", on: "runtime" },
  { permission: "iam.serviceAccounts.actAs", role: "roles/iam.serviceAccountUser", why: "run Cloud Build as the deployer itself", impact: "deploy", on: "self" },
];

/** The project roles the setup script grants: everything above that isn't conditional or on one service account. */
export const PROJECT_ROLES: readonly string[] = [...new Set(PERMISSIONS.filter((p) => (p.on ?? "project") === "project" && !p.when).map((p) => p.role))];

/** What each project role is for, as the setup script's comments say it. A test keeps it in step with PROJECT_ROLES. */
export const ROLE_WHY: Readonly<Record<string, string>> = {
  "roles/browser": "read the project's billing account (keys add)",
  "roles/serviceusage.serviceUsageConsumer": "use the project's APIs and see which are enabled",
  "roles/run.admin": "create, update and delete the service, and make it public",
  "roles/cloudbuild.builds.editor": "build the image, and count build minutes",
  "roles/logging.logWriter": "write build logs (builds run as the deployer)",
  "roles/artifactregistry.admin": "create the image repository, push images, delete old ones",
  "roles/storage.admin": "create the build-source bucket and upload the build context",
  "roles/cloudscheduler.admin": "create `schedules` jobs and count the 3 free ones",
  "roles/monitoring.viewer": "read this month's usage (status)",
};

/** The role for a permission named in a Google error ("Permission 'run.services.create' denied"), if it is one of ours. */
export function roleFor(detail: string): PermissionNeed | undefined {
  return PERMISSIONS.find((p) => new RegExp(`\\b${p.permission.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(detail));
}

export const deployerEmail = (project: string) => `${DEPLOYER_SA}@${project}.iam.gserviceaccount.com`;
export const runtimeEmail = (project: string) => `${RUNTIME_SA}@${project}.iam.gserviceaccount.com`;

/** `gcloud` commands that grant `role` to `member` on the project or on one service account. */
export function grantCommand(project: string, member: string, role: string, on: PermissionNeed["on"] = "project"): string {
  if (on === "project") return `gcloud projects add-iam-policy-binding ${project} --member ${member} --role ${role} --condition None`;
  const target = on === "runtime" ? runtimeEmail(project) : member.replace(/^serviceAccount:/, "");
  return `gcloud iam service-accounts add-iam-policy-binding ${target} --project ${project} --member ${member} --role ${role}`;
}

/**
 * One script, printed by `keys add cloudrun --setup`, for Cloud Shell or any gcloud signed in as a project Owner:
 * enables the APIs, creates the deployer and the runtime account, grants the deployer its project roles and Service
 * Account User on those two accounts only, then makes a key, or, where an organization blocks keys or `--keyless`
 * is given, lets the signed-in user impersonate the deployer instead. It never lifts an organization policy.
 */
export function setupGuide(options: SetupOptions): SetupGuide {
  const project = options.project ?? "";
  const width = Math.max(...PROJECT_ROLES.map((r) => r.length));
  const script = `#!/usr/bin/env bash
# FreeWeave × Google Cloud Run: one-time setup. Review it, then run it in Cloud Shell
# (https://shell.cloud.google.com) or wherever gcloud is signed in as an Owner of the project.
# It creates nothing that costs money.
set -euo pipefail
PROJECT="\${PROJECT:-${project || "$(gcloud config get-value project 2>/dev/null)"}}"
KEYLESS="\${KEYLESS:-${options.keyless ? 1 : 0}}"   # 1: no key file; you impersonate the deployer instead
[ -n "$PROJECT" ] || { echo "Set PROJECT=<project id> (or: gcloud config set project <id>)" >&2; exit 1; }
DEPLOYER="${DEPLOYER_SA}@$PROJECT.iam.gserviceaccount.com"
RUNTIME="${RUNTIME_SA}@$PROJECT.iam.gserviceaccount.com"

echo "1/5 Enabling the APIs FreeWeave calls (free)"
gcloud services enable ${APIS.join(" ")} --project "$PROJECT"

echo "2/5 Service accounts: $DEPLOYER (FreeWeave's key) and $RUNTIME (the service runs as it, no roles)"
gcloud iam service-accounts describe "$DEPLOYER" --project "$PROJECT" >/dev/null 2>&1 ||
  gcloud iam service-accounts create ${DEPLOYER_SA} --project "$PROJECT" --display-name "FreeWeave deployer"
gcloud iam service-accounts describe "$RUNTIME" --project "$PROJECT" >/dev/null 2>&1 ||
  gcloud iam service-accounts create ${RUNTIME_SA} --project "$PROJECT" --display-name "FreeWeave Cloud Run runtime (no roles)"

echo "3/5 Project roles for the deployer (exactly what FreeWeave's calls need)"
grant() {
  gcloud projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$DEPLOYER" --role "$1" --condition None --quiet >/dev/null
  echo "  $1"
}
${PROJECT_ROLES.map((r) => `grant ${r.padEnd(width)}  # ${ROLE_WHY[r]}`).join("\n")}

echo "4/5 Service Account User on $RUNTIME and on the deployer itself only (not project-wide)"
for SA in "$RUNTIME" "$DEPLOYER"; do
  gcloud iam service-accounts add-iam-policy-binding "$SA" --project "$PROJECT" \\
    --member "serviceAccount:$DEPLOYER" --role roles/iam.serviceAccountUser --quiet >/dev/null
  echo "  roles/iam.serviceAccountUser on $SA"
done

echo "5/5 Credentials for FreeWeave"
if [ "$KEYLESS" != 1 ] && gcloud iam service-accounts keys create freeweave-key.json --iam-account "$DEPLOYER" --project "$PROJECT"; then
  cat <<EOF

Done. Where you run FreeWeave (from Cloud Shell, download freeweave-key.json first):
  freeweave keys add cloudrun --token-stdin < freeweave-key.json
then delete freeweave-key.json. Check the roles any time with: freeweave plan --live
EOF
else
  # No key: KEYLESS=1, or the organization blocks key creation (constraints/iam.disableServiceAccountKeyCreation).
  # Nothing is relaxed: you impersonate the deployer with your own login instead.
  ME="$(gcloud config get-value account 2>/dev/null)"
  case "$ME" in *.gserviceaccount.com) MEMBER="serviceAccount:$ME" ;; *) MEMBER="user:$ME" ;; esac
  gcloud iam service-accounts add-iam-policy-binding "$DEPLOYER" --project "$PROJECT" \\
    --member "$MEMBER" --role roles/iam.serviceAccountTokenCreator --quiet >/dev/null
  cat <<EOF

No key was made; $ME may now impersonate the deployer. Where you run FreeWeave, signed in to gcloud as $ME:
  gcloud auth application-default login --impersonate-service-account $DEPLOYER
  freeweave keys add cloudrun --token-stdin < ~/.config/gcloud/application_default_credentials.json
(Windows: %APPDATA%\\\\gcloud\\\\application_default_credentials.json.) For CI, use Workload Identity Federation:
https://xjvmdutl.github.io/freeweave/guide/getting-started#google-cloud-run-without-a-key
Check the roles any time with: freeweave plan --live
EOF
fi
`;
  return {
    steps: [
      `Run this script once${project ? ` for project ${project}` : " (it uses `gcloud config get-value project`; set PROJECT=<id> to pick another)"}: in Cloud Shell, https://shell.cloud.google.com, or anywhere gcloud is signed in as a project Owner.`,
      "The project needs a billing account (Billing → Link a billing account); set a budget alert, since Google bills anything past the free tier.",
      `It grants ${PROJECT_ROLES.length} project roles and Service Account User on two service accounts only. No Service Usage Admin or Service Account Admin: the script enables the APIs and creates ${RUNTIME_SA} itself.`,
      "If your organization blocks service-account keys, the script makes none and sets up impersonation instead (KEYLESS=1 does that on purpose); it never lifts the organization policy.",
      "Then: freeweave plan --live checks the deployer's permissions before `up`.",
    ],
    script,
  };
}
