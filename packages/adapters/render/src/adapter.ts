import {
  jsonClient,
  NotImplementedError,
  ProviderApiError,
  type AccountIdentity,
  type Credential,
  type DeployInput,
  type FetchLike,
  type ProviderAdapter,
  type QuotaSnapshot,
} from "@freeweave/core";
import { meta } from "./meta.js";

export const RENDER_API = "https://api.render.com/v1";
const HOUR = 3_600_000;

interface Owner {
  id: string;
  name?: string;
  email?: string;
  type?: string;
}

interface Service {
  id: string;
  name: string;
  type?: string;
  suspended?: string;
  createdAt?: string;
  dashboardUrl?: string;
  serviceDetails?: { url?: string; plan?: string; region?: string };
}

interface Deploy {
  id: string;
  status: string;
}

const FAILED = new Set(["build_failed", "update_failed", "canceled", "pre_deploy_failed", "deactivated"]);

export interface RenderAdapterOptions {
  fetch?: FetchLike;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** How long to wait for a deploy to go live. Docker builds on the free plan are slow. */
  deployTimeoutMs?: number;
}

export function createRenderAdapter(options: RenderAdapterOptions = {}): ProviderAdapter {
  const now = options.now ?? (() => new Date());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeout = options.deployTimeoutMs ?? 20 * 60_000;
  const api = (cred: Credential) => jsonClient({ provider: "Render", baseUrl: RENDER_API, token: cred.token, fetch: options.fetch });

  async function verify(cred: Credential): Promise<AccountIdentity> {
    let owners: { owner: Owner }[];
    try {
      owners = (await api(cred).get<{ owner: Owner }[]>("/owners?limit=20")).data ?? [];
    } catch (e) {
      if (e instanceof ProviderApiError && (e.status === 401 || e.status === 403)) {
        throw new Error(`${e.message}. Use an API key from Account Settings → API Keys.`);
      }
      throw e;
    }
    const owner = owners[0]?.owner;
    if (!owner) throw new Error("This Render API key sees no workspace.");
    return { provider: meta.id, accountId: owner.id, label: owner.email ?? owner.name };
  }

  async function ownerOf(cred: Credential): Promise<string> {
    return cred.accountId ?? (await verify(cred)).accountId;
  }

  async function servicesOf(cred: Credential, ownerId: string, name?: string): Promise<Service[]> {
    const q = new URLSearchParams({ ownerId, limit: "100" });
    if (name) q.set("name", name);
    else q.set("type", "web_service");
    const { data } = await api(cred).get<{ service: Service }[]>(`/services?${q}`);
    return (data ?? []).map((d) => d.service);
  }

  async function waitLive(cred: Credential, service: Service, input: DeployInput): Promise<void> {
    const started = now().getTime();
    let last = "";
    for (;;) {
      const { data } = await api(cred).get<{ deploy: Deploy }[]>(`/services/${service.id}/deploys?limit=1`);
      const status = data?.[0]?.deploy.status ?? "created";
      if (status !== last) input.log(`deploy ${status.replace(/_/g, " ")}`);
      last = status;
      if (status === "live") return;
      if (FAILED.has(status)) {
        throw new Error(`Render deploy ${status.replace(/_/g, " ")}. Build and runtime logs: ${service.dashboardUrl ?? "the Render dashboard"}`);
      }
      if (now().getTime() - started > timeout) {
        throw new Error(`Render deploy still ${status.replace(/_/g, " ")} after ${Math.round(timeout / 60_000)} min. Follow it at ${service.dashboardUrl ?? "the Render dashboard"}, then run up again.`);
      }
      await sleep(10_000);
    }
  }

  return {
    meta,
    implemented: { verify: true, quota: true, deploy: ["backend"] },

    /** GET /owners — a Render API key belongs to one workspace, whose id is the account. */
    verify,

    /**
     * No usage API exists, so instance hours are estimated: every free web service that isn't
     * suspended counts as running since it was created or the month began, whichever is later.
     * Spun-down time isn't billed, so this over-counts, which is the safe side.
     */
    async quota(cred: Credential): Promise<QuotaSnapshot> {
      const ownerId = await ownerOf(cred);
      const t = now();
      const monthStart = Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1);
      const free = (await servicesOf(cred, ownerId)).filter((s) => s.serviceDetails?.plan === "free" && s.suspended !== "suspended");
      const hours = free.reduce((sum, s) => {
        const from = Math.max(monthStart, s.createdAt ? Date.parse(s.createdAt) : monthStart);
        return sum + Math.max(0, t.getTime() - from) / HOUR;
      }, 0);
      return {
        provider: meta.id,
        takenAt: t.toISOString(),
        confidence: "estimated",
        usages: [
          {
            key: "instanceHours",
            used: Math.round(hours),
            limit: meta.quotas[0]!.limit,
            resetsAt: new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 1)).toISOString(),
          },
        ],
        warnings: ["Render has no usage API: instance hours are estimated as if every free service never slept"],
      };
    },

    /**
     * A free Docker web service built by Render from spec.repo. The first `up` creates it; later
     * ones replace its env and start a new deploy. Waits until the deploy is live.
     */
    async deploy(input, cred) {
      const spec = input.spec;
      if (spec.layer !== "backend") throw new NotImplementedError(meta.id, `deploy(${spec.layer})`);
      if (spec.runtime !== "docker") throw new Error(`Render deploys runtime: docker backends; ${input.component} is ${spec.runtime}.`);
      if (!spec.repo) {
        throw new Error(`Set components.${input.component}.repo to the Git repository Render should build (e.g. https://github.com/you/app).`);
      }
      const client = api(cred);
      const ownerId = await ownerOf(cred);
      const envVars = Object.entries(input.env).map(([key, value]) => ({ key, value }));

      let service = (await servicesOf(cred, ownerId, input.resourceName)).find((s) => s.name === input.resourceName);
      if (service) {
        await client.put(`/services/${service.id}/env-vars`, envVars);
        await client.post(`/services/${service.id}/deploys`, {});
        input.log(`Render service ${service.id} redeploying`);
      } else {
        const rootDir = (spec.path ?? "").replace(/^\.\/?/, "").replace(/\/$/, "");
        try {
          const { data } = await client.post<{ service: Service; deployId?: string }>("/services", {
            type: "web_service",
            name: input.resourceName,
            ownerId,
            repo: spec.repo,
            ...(spec.branch ? { branch: spec.branch } : {}),
            ...(rootDir ? { rootDir } : {}),
            autoDeployTrigger: "off",
            envVars,
            serviceDetails: {
              runtime: "docker",
              plan: "free",
              region: renderRegion(input.regionHint),
              numInstances: 1,
              envSpecificDetails: { dockerfilePath: spec.dockerfile ?? "./Dockerfile", dockerContext: "." },
            },
          });
          service = data.service;
        } catch (e) {
          if (e instanceof ProviderApiError && e.status === 402) {
            throw new Error(`${e.message}. Render asked for payment details; FreeWeave only creates free services, so nothing was created.`);
          }
          if (e instanceof ProviderApiError && e.status >= 400 && e.status < 500 && /repo|git|github|access/i.test(e.detail)) {
            throw new Error(
              `${e.message}. Render can only build repositories it can read: add GitHub under Account Settings → Git Deployment Credentials in the Render dashboard (needed even if you signed up with GitHub's app installed), and give the Render GitHub app access to ${spec.repo}.`,
            );
          }
          throw e;
        }
        input.log(`Render service ${service.id} created in ${service.serviceDetails?.region ?? renderRegion(input.regionHint)} (free plan); building ${spec.repo}`);
      }

      await waitLive(cred, service, input);
      const url = service.serviceDetails?.url ?? (await client.get<Service>(`/services/${service.id}`)).data.serviceDetails?.url;
      if (!url) throw new Error(`Render service ${service.id} is live but has no URL.`);
      return { resourceId: service.id, outputs: { url, serviceId: service.id }, secrets: {} };
    },

    async destroy(resource, cred) {
      if (resource.layer !== "backend") throw new Error(`Render cannot destroy ${resource.layer}`);
      await api(cred).del(`/services/${encodeURIComponent(resource.resourceId)}`);
    },
  };
}

/** FreeWeave region hint → Render region. Asia goes to Singapore, the only Asian region. */
export function renderRegion(hint?: string): string {
  if (!hint) return "oregon";
  if (hint.startsWith("ap-")) return "singapore";
  if (hint.startsWith("eu-")) return "frankfurt";
  if (hint === "us-east") return "virginia";
  return "oregon";
}
