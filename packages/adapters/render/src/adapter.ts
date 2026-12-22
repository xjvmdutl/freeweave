import {
  jsonClient,
  NotImplementedError,
  ProviderApiError,
  type AccountIdentity,
  type Credential,
  type DeployInput,
  type DiscoveredResource,
  type Discovery,
  type DnsRecord,
  type DomainStatus,
  type FetchLike,
  type LogEntry,
  type LogsOptions,
  type ProviderAdapter,
  type QuotaSnapshot,
} from "@freeweave/core";
import { meta } from "./meta.js";
import { pythonCommands } from "./python.js";

export const RENDER_API = "https://api.render.com/v1";
/** Render's load balancer, for an apex domain (https://render.com/docs/custom-domains). */
export const RENDER_APEX_IP = "216.24.57.1";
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
  serviceDetails?: { url?: string; plan?: string; region?: string; runtime?: string; env?: string };
}

interface Deploy {
  id: string;
  status: string;
}

interface CustomDomain {
  id?: string;
  name: string;
  domainType?: "apex" | "subdomain";
  verificationStatus?: "verified" | "unverified";
}

/** List endpoints wrap each item ({ customDomain, cursor }); single reads don't. */
const unwrap = (x: unknown): CustomDomain => ((x as { customDomain?: CustomDomain })?.customDomain ?? x) as CustomDomain;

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
     * A free web service built by Render from spec.repo: from its Dockerfile (`runtime: docker`) or
     * with Render's Node.js or Python runtime and build/start commands (`runtime: node` / `python`). The first `up`
     * creates it; later ones replace its env (and commands) and start a new deploy. Waits until live.
     */
    async deploy(input, cred) {
      const spec = input.spec;
      if (spec.layer !== "backend") throw new NotImplementedError(meta.id, `deploy(${spec.layer})`);
      if (spec.runtime !== "docker" && spec.runtime !== "node" && spec.runtime !== "python") {
        throw new Error(`Render deploys runtime: docker, node or python backends; ${input.component} is ${spec.runtime}.`);
      }
      const prebuilt = spec.runtime === "docker" ? spec.image : undefined;
      if (!spec.repo && !prebuilt) {
        throw new Error(
          `Set components.${input.component}.repo to the Git repository Render should build (e.g. https://github.com/you/app)` +
            (spec.runtime === "docker" ? `, or components.${input.component}.image to a prebuilt Docker image (e.g. nginx:latest).` : "."),
        );
      }
      const client = api(cred);
      const ownerId = await ownerOf(cred);
      const envVars = Object.entries(input.env).map(([key, value]) => ({ key, value }));
      // A native runtime builds with commands instead of a Dockerfile.
      const node = spec.runtime === "node" ? await nodeCommands(input) : spec.runtime === "python" ? await pythonCommands(input) : undefined;

      let service = (await servicesOf(cred, ownerId, input.resourceName)).find((s) => s.name === input.resourceName);
      if (service) {
        if (node) await client.patch(`/services/${service.id}`, { serviceDetails: { envSpecificDetails: node } });
        await client.put(`/services/${service.id}/env-vars`, envVars);
        await client.post(`/services/${service.id}/deploys`, prebuilt ? { imageUrl: prebuilt } : {});
        input.log(`Render service ${service.id} redeploying${prebuilt ? ` ${prebuilt}` : ""}`);
      } else {
        const rootDir = (spec.path ?? "").replace(/^\.\/?/, "").replace(/\/$/, "");
        try {
          const payload = prebuilt
            ? {
                type: "web_service",
                name: input.resourceName,
                ownerId,
                image: { ownerId, imagePath: prebuilt },
                autoDeployTrigger: "off",
                envVars,
                serviceDetails: {
                  runtime: "image",
                  plan: "free",
                  region: renderRegion(input.regionHint),
                  numInstances: 1,
                },
              }
            : {
                type: "web_service",
                name: input.resourceName,
                ownerId,
                repo: spec.repo,
                ...(spec.branch ? { branch: spec.branch } : {}),
                ...(rootDir ? { rootDir } : {}),
                autoDeployTrigger: "off",
                envVars,
                serviceDetails: {
                  runtime: node ? spec.runtime : "docker",
                  plan: "free",
                  region: renderRegion(input.regionHint),
                  numInstances: 1,
                  envSpecificDetails: node ?? { dockerfilePath: spec.dockerfile ?? "./Dockerfile", dockerContext: "." },
                },
              };
          const { data } = await client.post<{ service: Service; deployId?: string }>("/services", payload);
          service = data.service;
        } catch (e) {
          if (e instanceof ProviderApiError && e.status === 402) {
            throw new Error(`${e.message}. Render asked for payment details; FreeWeave only creates free services, so nothing was created.`);
          }
          if (!prebuilt && e instanceof ProviderApiError && e.status >= 400 && e.status < 500 && /repo|git|github|access/i.test(e.detail)) {
            throw new Error(
              `${e.message}. Render can only build repositories it can read: add GitHub under Account Settings → Git Deployment Credentials in the Render dashboard (needed even if you signed up with GitHub's app installed), and give the Render GitHub app access to ${spec.repo}.`,
            );
          }
          throw e;
        }
        input.log(
          `Render service ${service.id} created in ${service.serviceDetails?.region ?? renderRegion(input.regionHint)} (free plan); ${prebuilt ? `pulling ${prebuilt}` : `building ${spec.repo}`}`,
        );
        if (node) input.log(`build: ${node.buildCommand} · start: ${node.startCommand} (the app must listen on ${spec.runtime === "python" ? "0.0.0.0:$PORT" : "process.env.PORT"})`);
        if (spec.runtime === "python") input.log("Python version: Render's default for new services, or .python-version at the repo root");
      }

      await waitLive(cred, service, input);
      const url = service.serviceDetails?.url ?? (await client.get<Service>(`/services/${service.id}`)).data.serviceDetails?.url;
      if (!url) throw new Error(`Render service ${service.id} is live but has no URL.`);
      return { resourceId: service.id, outputs: { url, serviceId: service.id }, secrets: {} };
    },

    /** The workspace's web services, as backends. Paid ones are listed with a note: adopting them doesn't make them free. */
    async discover(cred: Credential): Promise<Discovery> {
      const services = await servicesOf(cred, await ownerOf(cred));
      const resources = services.map((s): DiscoveredResource => {
        const d = s.serviceDetails ?? {};
        const runtime = d.runtime ?? d.env;
        const notes: string[] = [];
        if (d.plan && d.plan !== "free") notes.push(`plan ${d.plan} is not the free plan`);
        if (s.suspended === "suspended") notes.push("suspended");
        return {
          resourceId: s.id,
          name: s.name,
          layer: "backend",
          region: d.region,
          outputs: { ...(d.url ? { url: d.url } : {}), serviceId: s.id },
          meta: runtime ? { runtime } : {},
          notes,
        };
      });
      return { resources, warnings: [] };
    },

    async destroy(resource, cred) {
      if (resource.layer !== "backend") throw new Error(`Render cannot destroy ${resource.layer}`);
      await api(cred).del(`/services/${encodeURIComponent(resource.resourceId)}`);
    },

    /**
     * A custom domain on the web service: added if it isn't yet, then verified. Render checks that the DNS record
     * points at the service and issues the certificate itself once it does.
     */
    async domain(resource, hostname, cred): Promise<DomainStatus> {
      if (resource.layer !== "backend") throw new Error(`Render can't attach a domain to a ${resource.layer}`);
      const target = resource.outputs.url ? new URL(resource.outputs.url).host : undefined;
      if (!target) throw new Error(`Render service ${resource.resourceId} has no URL to point ${hostname} at; run up again.`);
      const client = api(cred);
      const base = `/services/${encodeURIComponent(resource.resourceId)}/custom-domains`;
      const one = `${base}/${encodeURIComponent(hostname)}`;

      let domain: CustomDomain;
      try {
        domain = unwrap((await client.get<unknown>(one)).data);
      } catch (e) {
        if (!(e instanceof ProviderApiError) || e.status !== 404) throw e;
        try {
          const { data } = await client.post<unknown>(base, { name: hostname });
          domain = (Array.isArray(data) ? data : [data]).map(unwrap).find((d) => d?.name === hostname) ?? { name: hostname };
        } catch (e2) {
          if (e2 instanceof ProviderApiError && e2.status === 409) {
            throw new Error(`${e2.message}. ${hostname} is already a custom domain on Render; remove it from the other service first.`);
          }
          throw e2;
        }
      }
      if (domain.verificationStatus !== "verified") {
        // Ask Render to check DNS now. It refuses while the record is missing, which is the pending case.
        const checked = await client.post(`${one}/verify`, {}).then(
          () => true,
          (e: unknown) => {
            if (e instanceof ProviderApiError && e.status < 500) return false;
            throw e;
          },
        );
        if (checked) domain = unwrap((await client.get<unknown>(one)).data);
      }

      const apex = domain.domainType ? domain.domainType === "apex" : hostname.split(".").length === 2;
      const records: DnsRecord[] = [apex ? { type: "A", name: hostname, value: RENDER_APEX_IP } : { type: "CNAME", name: hostname, value: target }];
      return domain.verificationStatus === "verified"
        ? { hostname, status: "active", records, detail: "verified; Render issues the certificate itself" }
        : { hostname, status: "pending", records, detail: `waiting for DNS to point at ${target}` };
    },

    /** A suspended service still exists. */
    async exists(resource, cred) {
      try {
        await api(cred).get(`/services/${encodeURIComponent(resource.resourceId)}`);
        return true;
      } catch (e) {
        if (e instanceof ProviderApiError && e.status === 404) return false;
        throw e;
      }
    },

    /** Recent service logs from Render's Logs API. */
    async logs(resource, opts: LogsOptions, cred): Promise<LogEntry[]> {
      const ownerId = await ownerOf(cred);
      const q = new URLSearchParams({
        ownerId,
        resource: resource.resourceId,
        limit: String(Math.min(Math.max(opts.limit ?? 100, 1), 500)),
        direction: "backward",
      });
      if (opts.since) q.set("startTime", opts.since.toISOString());
      if (opts.level === "error") q.set("level", "error");
      type RenderLog = { timestamp?: string; message?: string; labels?: { name: string; value: string }[] };
      const { data } = await api(cred).get<{ logs?: RenderLog[] } | RenderLog[]>(`/logs?${q}`);
      const raw = Array.isArray(data) ? data : (data?.logs ?? []);
      const mapLevel = (labels?: { name: string; value: string }[]): LogEntry["level"] => {
        const lv = labels?.find((l) => l.name === "level")?.value.toLowerCase();
        if (lv === "error" || lv === "fatal" || lv === "critical") return "error";
        if (lv === "warn" || lv === "warning") return "warn";
        if (lv === "debug" || lv === "trace") return "debug";
        return "info";
      };
      return raw
        .map((r) => ({
          at: r.timestamp ?? now().toISOString(),
          level: mapLevel(r.labels),
          message: (r.message ?? "").trimEnd(),
        }))
        .filter((e) => e.message.length > 0)
        .sort((a, b) => a.at.localeCompare(b.at));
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

/** Package managers by lockfile, most specific first. */
const LOCKFILES: [file: string, install: string, run: string][] = [
  ["pnpm-lock.yaml", "corepack enable && pnpm install --frozen-lockfile", "pnpm"],
  ["yarn.lock", "yarn install --frozen-lockfile", "yarn"],
  ["package-lock.json", "npm ci", "npm"],
];

/**
 * Build and start commands for Render's Node.js runtime: `build`/`start` from stack.yaml, otherwise
 * derived from package.json in `path` (its `build` and `start` scripts) and the lockfile beside it.
 * Without a `start` script, `main` (relative to stack.yaml, taken to be at the repo root) runs with node.
 */
export async function nodeCommands(input: DeployInput): Promise<{ buildCommand: string; startCommand: string }> {
  const spec = input.spec;
  if (spec.layer !== "backend") throw new Error("Only backends have build and start commands.");
  const dir = (spec.path ?? "").replace(/^\.\/?/, "").replace(/\/$/, "");
  const at = (f: string) => (dir ? `${dir}/${f}` : f);
  const exists = async (f: string) => input.readFile(at(f)).then(() => true, () => false);

  let pkg: { scripts?: Record<string, string> } | undefined;
  try {
    pkg = JSON.parse(new TextDecoder().decode(await input.readFile(at("package.json"))));
  } catch {
    pkg = undefined;
  }
  if (spec.build && spec.start) return { buildCommand: spec.build, startCommand: spec.start };
  if (!pkg) {
    throw new Error(`No ${at("package.json")} next to stack.yaml to infer how to build ${input.component}; set its build and start commands.`);
  }

  let install = "npm install";
  let run = "npm";
  for (const [file, cmd, pm] of LOCKFILES) {
    if (await exists(file)) {
      install = cmd;
      run = pm;
      break;
    }
  }
  const scripts = pkg.scripts ?? {};
  const buildCommand = spec.build ?? (scripts.build ? `${install} && ${run} run build` : install);
  let startCommand = spec.start;
  if (!startCommand && scripts.start) startCommand = `${run} start`;
  if (!startCommand && spec.main) {
    const main = spec.main.replace(/^\.\//, "");
    const rel = dir && main.startsWith(`${dir}/`) ? main.slice(dir.length + 1) : main;
    if (/\.(ts|mts|cts|tsx)$/.test(rel)) {
      throw new Error(`${input.component}'s main is TypeScript (${spec.main}) and package.json has no start script; add one, or set start.`);
    }
    startCommand = `node ${rel}`;
  }
  if (!startCommand) throw new Error(`Can't tell how to start ${input.component}: add a start script to ${at("package.json")}, or set start.`);
  return { buildCommand, startCommand };
}
