import { ProviderApiError, type FetchLike, type SpendGuardExtras, type SpendGuardStatus } from "@freeweave/core";
import { isStatus, type GoogleClient, type ServiceAccountKey } from "./google.js";

/**
 * The Cloud Run spend guard: a budget on the billing account that publishes to a Pub/Sub topic, and a kill switch
 * subscribed to that topic that unlinks billing from the project when the cost passes the budget
 * (https://cloud.google.com/billing/docs/how-to/disable-billing-with-notifications).
 *
 * - Budget: Cloud Billing Budget API (https://cloud.google.com/billing/docs/reference/budget/rest). Without a
 *   currency code, the amount is in the billing account's own currency. Pub/Sub notifications are sent several
 *   times a day whatever the thresholds; the thresholds only drive the e-mails to billing admins.
 * - Topic: Pub/Sub API (https://cloud.google.com/pubsub/docs/reference/rest). The budget service is granted
 *   publish on the topic when the budget is connected to it.
 * - Kill switch: code that runs somewhere with permission to unlink billing. Not on Google Cloud: a Cloud Run
 *   function would be another image in Artifact Registry's free 0.5 GiB and another build. When the CLI lends a
 *   deployer (a Worker on the registered Cloudflare account), `setup` installs it: the service account
 *   `freeweave-guard` with Project Billing Manager only, a key for it, the Worker, and a push subscription signed as
 *   that account. Otherwise the user deploys one. The check sees that something is subscribed to the topic; for
 *   FreeWeave's own subscription it also asks the Worker's /health.
 * - Cloud billing data lags by hours, so a kill switch stops spending soon after the budget is passed, not at 0.
 */

const BUDGETS = "https://billingbudgets.googleapis.com/v1";
const PUBSUB = "https://pubsub.googleapis.com/v1";
const BILLING = "https://cloudbilling.googleapis.com/v1";
const CRM = "https://cloudresourcemanager.googleapis.com/v3";
const RUN = "https://run.googleapis.com/v2";
const CRM_V1 = "https://cloudresourcemanager.googleapis.com/v1";
const IAM = "https://iam.googleapis.com/v1";

/** The kill switch's own account: it may only change the project's billing link. */
export const GUARD_SA = "freeweave-guard";
/** FreeWeave's push subscription from the guard topic to the kill switch. */
export const KILL_SWITCH_SUBSCRIPTION = "freeweave-billing-killswitch";
/** More APIs the kill switch install uses (free to enable). */
export const KILL_SWITCH_APIS = ["iam.googleapis.com", "cloudresourcemanager.googleapis.com"];
/** Cloud Billing's publisher for budget notifications. */
export const BUDGET_PUBLISHER = "serviceAccount:billing-budget-alert@system.gserviceaccount.com";

export const GUARD_TOPIC = "freeweave-billing";
export const GUARD_BUDGET = "FreeWeave spend guard";
/** APIs the guard uses; enabling them is free, and budget notifications are far inside Pub/Sub's free 10 GiB. */
export const GUARD_APIS = ["billingbudgets.googleapis.com", "pubsub.googleapis.com"];
export const KILL_SWITCH_GUIDE = "https://cloud.google.com/billing/docs/how-to/disable-billing-with-notifications";
/** Alert e-mails at 1%, 50% and 100% of the budget. */
export const GUARD_THRESHOLDS = [0.01, 0.5, 1];

interface Money {
  currencyCode?: string;
  units?: string;
  nanos?: number;
}

export interface Budget {
  name: string;
  displayName?: string;
  budgetFilter?: { projects?: string[] };
  amount?: { specifiedAmount?: Money; lastPeriodAmount?: Record<string, never> };
  notificationsRule?: { pubsubTopic?: string; schemaVersion?: string };
}

interface RunService {
  name: string;
  labels?: Record<string, string>;
  scaling?: { minInstanceCount?: number };
  template?: {
    scaling?: { minInstanceCount?: number; maxInstanceCount?: number };
    containers?: { resources?: { cpuIdle?: boolean } }[];
  };
}

export interface SpendGuardDeps {
  g: GoogleClient;
  /** Regions FreeWeave deploys to, whose services are checked for the free shape. */
  regions: readonly string[];
  /** Enable APIs on the key's project and wait for it. */
  enableApis(key: ServiceAccountKey, services: readonly string[]): Promise<void>;
  /** For the kill switch's /health. */
  fetch?: FetchLike;
}

interface IamPolicy {
  bindings?: { role: string; members: string[] }[];
  etag?: string;
}

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));
const disabled = (e: unknown) => e instanceof ProviderApiError && /SERVICE_DISABLED|has not been used in project|is disabled/i.test(e.detail);

function amountOf(b: Budget): string {
  const m = b.amount?.specifiedAmount;
  if (m) return `${Number(m.units ?? 0) + (m.nanos ?? 0) / 1e9}${m.currencyCode ? ` ${m.currencyCode}` : ""}`;
  return b.amount?.lastPeriodAmount ? "last month's spend" : "?";
}

export function createSpendGuard({ g, regions, enableApis, fetch }: SpendGuardDeps) {
  const killSwitchSteps = (key: ServiceAccountKey, topic: string) => [
    `Deploy a kill switch subscribed to ${topic} that unlinks billing from ${key.project_id} when the cost passes the budget: follow ${KILL_SWITCH_GUIDE} (a Cloud Run function, or any HTTPS endpoint behind a push subscription).`,
    `Let it unlink billing: gcloud projects add-iam-policy-binding ${key.project_id} --member serviceAccount:<the kill switch's service account> --role roles/billing.projectManager`,
    "Check it: freeweave guard cloudrun",
  ];

  /** What to do when the key can't read or write budgets. */
  function accessSteps(key: ServiceAccountKey, billing: string, e: unknown): string[] {
    const steps = disabled(e)
      ? [`Enable the APIs: gcloud services enable ${GUARD_APIS.join(" ")} --project ${key.project_id}`]
      : [
          `Let the key manage budgets: gcloud billing accounts add-iam-policy-binding ${billing} --member serviceAccount:${key.client_email} --role roles/billing.costsManager`,
          `and Pub/Sub topics: gcloud projects add-iam-policy-binding ${key.project_id} --member serviceAccount:${key.client_email} --role roles/pubsub.admin`,
        ];
    return [
      ...steps,
      "Then: freeweave guard setup cloudrun",
      `Or set the budget and kill switch up yourself (${KILL_SWITCH_GUIDE}) and record it: freeweave guard confirm cloudrun`,
    ];
  }

  async function listBudgets(key: ServiceAccountKey, billing: string): Promise<Budget[]> {
    const budgets: Budget[] = [];
    let page = "";
    do {
      const q = new URLSearchParams({ pageSize: "100", ...(page ? { pageToken: page } : {}) });
      const r = await g.get<{ budgets?: Budget[]; nextPageToken?: string }>(key, `${BUDGETS}/billingAccounts/${billing}/budgets?${q}`);
      budgets.push(...(r.budgets ?? []));
      page = r.nextPageToken ?? "";
    } while (page);
    return budgets;
  }

  async function subscriptionCount(key: ServiceAccountKey, topic: string): Promise<number> {
    let count = 0;
    let page = "";
    do {
      const q = new URLSearchParams({ pageSize: "100", ...(page ? { pageToken: page } : {}) });
      const r = await g.get<{ subscriptions?: string[]; nextPageToken?: string }>(key, `${PUBSUB}/${topic}/subscriptions?${q}`);
      count += r.subscriptions?.length ?? 0;
      page = r.nextPageToken ?? "";
    } while (page);
    return count;
  }

  /** The billing account linked to the project, or null when billing is unlinked. */
  async function billingOf(key: ServiceAccountKey): Promise<string | null> {
    const info = await g.get<{ billingAccountName?: string; billingEnabled?: boolean }>(key, `${BILLING}/projects/${key.project_id}/billingInfo`);
    const billing = info.billingAccountName?.replace(/^billingAccounts\//, "");
    return billing && info.billingEnabled !== false ? billing : null;
  }

  /** Budgets that count this project's cost: no project filter (the whole billing account), or one naming it. */
  async function covering(key: ServiceAccountKey, budgets: Budget[]): Promise<Budget[]> {
    let number: string | undefined;
    if (budgets.some((b) => b.budgetFilter?.projects?.length)) {
      // The API returns projects by number; the key's project is known by id.
      number = await g
        .get<{ name?: string }>(key, `${CRM}/projects/${key.project_id}`)
        .then((p) => p.name?.replace(/^projects\//, ""))
        .catch(() => undefined);
    }
    return budgets.filter((b) => {
      const ps = b.budgetFilter?.projects ?? [];
      return ps.length === 0 || ps.includes(`projects/${key.project_id}`) || (number !== undefined && ps.includes(`projects/${number}`));
    });
  }

  /** FreeWeave's services must stay at min 0, max 1, CPU only during requests: anything else bills past the free tier. */
  async function scalingWarnings(key: ServiceAccountKey): Promise<{ details: string[]; warnings: string[] }> {
    const ok: string[] = [];
    const warnings: string[] = [];
    try {
      for (const region of regions) {
        const { services = [] } = await g.get<{ services?: RunService[] }>(key, `${RUN}/projects/${key.project_id}/locations/${region}/services`);
        for (const s of services) {
          if (s.labels?.["managed-by"] !== "freeweave") continue;
          const name = s.name.slice(s.name.lastIndexOf("/") + 1);
          const min = Math.max(s.template?.scaling?.minInstanceCount ?? 0, s.scaling?.minInstanceCount ?? 0);
          // Cloud Run's default maximum is 100 instances.
          const max = s.template?.scaling?.maxInstanceCount ?? 100;
          const cpuIdle = s.template?.containers?.every((c) => c.resources?.cpuIdle === true) ?? false;
          const off = [
            min > 0 ? `min ${min} instance${min === 1 ? "" : "s"} (idle instances are billed)` : "",
            max > 1 ? `max ${max} instances (the free-tier math assumes 1)` : "",
            !cpuIdle ? "CPU always allocated (instance-based billing)" : "",
          ].filter(Boolean);
          if (off.length) warnings.push(`Cloud Run service ${name} (${region}) was changed outside FreeWeave: ${off.join(", ")}. \`freeweave up --force\` puts it back.`);
          else ok.push(name);
        }
      }
    } catch (e) {
      warnings.push(`Couldn't check the Cloud Run services' scaling (${reason(e)}).`);
    }
    const details = ok.length ? [`${ok.length} FreeWeave service${ok.length === 1 ? "" : "s"} at min 0, max 1, CPU only during requests`] : [];
    return { details, warnings };
  }

  /** FreeWeave's push subscription on this topic, if there is one. */
  async function ourKillSwitch(key: ServiceAccountKey, topic: string): Promise<{ endpoint: string } | null> {
    const project = topic.split("/")[1];
    const sub = await g
      .get<{ topic?: string; pushConfig?: { pushEndpoint?: string } }>(key, `${PUBSUB}/projects/${project}/subscriptions/${KILL_SWITCH_SUBSCRIPTION}`)
      .catch(() => null);
    return sub?.topic === topic && sub.pushConfig?.pushEndpoint ? { endpoint: sub.pushConfig.pushEndpoint } : null;
  }

  async function healthOf(endpoint: string): Promise<string> {
    if (!fetch) return "ok";
    return fetch(new URL("/health", endpoint).toString(), { method: "GET", headers: {} })
      .then((r) => (r.ok ? "ok" : `answered HTTP ${r.status}`))
      .catch((e: unknown) => `didn't answer (${reason(e)})`);
  }

  /** Add `member` to `role`, read-modify-write. */
  async function grant(key: ServiceAccountKey, resource: string, role: string, member: string, getMethod: "GET" | "POST" = "POST"): Promise<void> {
    const policy = getMethod === "GET" ? await g.get<IamPolicy>(key, `${resource}:getIamPolicy`) : await g.post<IamPolicy>(key, `${resource}:getIamPolicy`, {});
    const bindings = [...(policy.bindings ?? [])];
    const b = bindings.find((x) => x.role === role);
    if (b?.members.includes(member)) return;
    if (b) b.members = [...b.members, member];
    else bindings.push({ role, members: [member] });
    await g.post(key, `${resource}:setIamPolicy`, { policy: { ...policy, bindings } });
  }

  /**
   * The kill switch on `topic`: the account freeweave-guard (Project Billing Manager on the project, nothing else;
   * Pub/Sub may sign pushes as it), a fresh key for it, the kill switch deployed with that key, and the push
   * subscription. Older keys are deleted once the kill switch runs with the new one.
   */
  async function installKillSwitch(key: ServiceAccountKey, topic: string, deploy: NonNullable<SpendGuardExtras["deployKillSwitch"]>, log: (m: string) => void): Promise<void> {
    const step = async <T>(what: string, needs: string, run: () => Promise<T>): Promise<T> => {
      try {
        return await run();
      } catch (e) {
        if (disabled(e)) throw new Error(`${what}: ${reason(e)}. Enable the APIs: gcloud services enable ${[...GUARD_APIS, ...KILL_SWITCH_APIS].join(" ")} --project ${key.project_id}`);
        throw new Error(`${what}: ${reason(e)}${isStatus(e, 401, 403) ? `. ${key.client_email} needs ${needs}.` : ""}`);
      }
    };
    await enableApis(key, KILL_SWITCH_APIS);
    const number = await step("Reading the project number", "Browser (roles/browser)", async () => {
      const p = await g.get<{ projectNumber?: string }>(key, `${CRM_V1}/projects/${key.project_id}`);
      if (!p.projectNumber) throw new Error("no project number in the answer");
      return p.projectNumber;
    });
    const email = `${GUARD_SA}@${key.project_id}.iam.gserviceaccount.com`;
    const sa = `${IAM}/projects/${key.project_id}/serviceAccounts/${email}`;
    await step(`Creating the service account ${GUARD_SA}`, "Service Account Admin (roles/iam.serviceAccountAdmin)", async () => {
      try {
        await g.get(key, sa);
      } catch (e) {
        if (!isStatus(e, 404)) throw e;
        await g.post(key, `${IAM}/projects/${key.project_id}/serviceAccounts`, {
          accountId: GUARD_SA,
          serviceAccount: { displayName: "FreeWeave kill switch: unlinks billing when the budget is passed" },
        });
        log(`service account ${email} created`);
      }
    });
    await step(`Letting ${GUARD_SA} unlink billing`, "Project IAM Admin (roles/resourcemanager.projectIamAdmin)", () =>
      grant(key, `${CRM_V1}/projects/${key.project_id}`, "roles/billing.projectManager", `serviceAccount:${email}`),
    );
    // Pub/Sub signs each push with a token for freeweave-guard; the kill switch accepts nothing else.
    await step(`Letting Pub/Sub sign pushes as ${GUARD_SA}`, "Service Account Admin (roles/iam.serviceAccountAdmin)", () =>
      grant(key, sa, "roles/iam.serviceAccountTokenCreator", `serviceAccount:service-${number}@gcp-sa-pubsub.iam.gserviceaccount.com`),
    );
    await step("Letting Cloud Billing publish to the topic", "Pub/Sub Admin (roles/pubsub.admin)", () =>
      grant(key, `${PUBSUB}/${topic}`, "roles/pubsub.publisher", BUDGET_PUBLISHER, "GET"),
    );
    const created = await step(`Creating a key for ${GUARD_SA}`, "Service Account Key Admin (roles/iam.serviceAccountKeyAdmin)", () =>
      g.post<{ name: string; privateKeyData?: string }>(key, `${sa}/keys`, { privateKeyType: "TYPE_GOOGLE_CREDENTIALS_FILE" }),
    );
    if (!created.privateKeyData) throw new Error(`Google returned no key data for ${GUARD_SA}.`);
    log("deploying the kill switch …");
    const endpoint = await deploy({ GCP_SA_KEY: Buffer.from(created.privateKeyData, "base64").toString("utf8"), PUSH_SA: email, GCP_PROJECT: key.project_id }, ["GCP_SA_KEY"]);
    log(`kill switch at ${endpoint}`);
    const keys = await g.get<{ keys?: { name: string }[] }>(key, `${sa}/keys?keyTypes=USER_MANAGED`).catch(() => ({ keys: [] }));
    for (const k of keys.keys ?? []) if (k.name !== created.name) await g.del(key, `${IAM}/${k.name}`).catch(() => undefined);

    const pushConfig = { pushEndpoint: endpoint, oidcToken: { serviceAccountEmail: email, audience: endpoint } };
    const sub = `projects/${key.project_id}/subscriptions/${KILL_SWITCH_SUBSCRIPTION}`;
    await step("Subscribing the kill switch to the topic", `Pub/Sub Admin (roles/pubsub.admin) and Service Account User (roles/iam.serviceAccountUser) on ${GUARD_SA}`, async () => {
      try {
        await g.put(key, `${PUBSUB}/${sub}`, { topic, pushConfig, ackDeadlineSeconds: 60, messageRetentionDuration: "86400s", labels: { "managed-by": "freeweave" } });
      } catch (e) {
        if (!isStatus(e, 409)) throw e;
        await g.post(key, `${PUBSUB}/${sub}:modifyPushConfig`, { pushConfig });
      }
    });
    log(`push subscription ${sub} → kill switch`);
  }

  /** The budget and kill switch, without the scaling check. */
  async function guard(key: ServiceAccountKey): Promise<SpendGuardStatus> {
    let billing: string | null;
    try {
      billing = await billingOf(key);
    } catch (e) {
      return { status: "unknown", details: [`Couldn't read ${key.project_id}'s billing account (${reason(e)}).`], steps: accessSteps(key, "<billing account id>", e) };
    }
    if (!billing) {
      return {
        status: "present",
        details: [`${key.project_id} has no billing account linked, so nothing can be charged (did the kill switch unlink it?). Cloud Run won't serve until billing is linked again.`],
      };
    }

    let budgets: Budget[];
    try {
      budgets = await covering(key, await listBudgets(key, billing));
    } catch (e) {
      return { status: "unknown", details: [`Couldn't read the budgets of billing account ${billing} (${reason(e)}).`], steps: accessSteps(key, billing, e) };
    }
    const setup = ["Create the budget and its topic: freeweave guard setup cloudrun", ...killSwitchSteps(key, `projects/${key.project_id}/topics/${GUARD_TOPIC}`).slice(0, 2)];
    if (!budgets.length) return { status: "missing", details: [`Billing account ${billing} has no budget that covers ${key.project_id}.`], steps: setup };

    const wired = budgets.filter((b) => b.notificationsRule?.pubsubTopic);
    if (!wired.length) {
      const names = budgets.map((b) => `"${b.displayName ?? b.name}"`).join(", ");
      return { status: "missing", details: [`Budget ${names} sends no Pub/Sub notifications, so nothing can stop the spending.`], steps: setup };
    }

    const details: string[] = [];
    const problems: string[] = [];
    let silent: string | undefined;
    for (const b of wired) {
      const topic = b.notificationsRule!.pubsubTopic!;
      const line = `budget "${b.displayName ?? b.name}" (${amountOf(b)}) → ${topic}`;
      try {
        const n = await subscriptionCount(key, topic);
        if (n > 0) {
          const ours = await ourKillSwitch(key, topic);
          if (ours) {
            details.push(`${line} → FreeWeave's kill switch ${ours.endpoint} (unlinks billing at 100%)`);
            const health = await healthOf(ours.endpoint);
            return health === "ok"
              ? { status: "present", details }
              : { status: "present", details, warnings: [`The kill switch ${ours.endpoint} ${health}: \`freeweave guard setup cloudrun\` deploys it again.`] };
          }
          details.push(
            `${line} → ${n} subscriber${n === 1 ? "" : "s"}: the kill switch (FreeWeave can't see what it does; it should unlink billing, ${KILL_SWITCH_GUIDE})`,
          );
          return { status: "present", details };
        }
        silent ??= topic;
        details.push(`${line}, which nothing subscribes to: no kill switch.`);
      } catch (e) {
        problems.push(`${line}: couldn't list its subscriptions (${reason(e)}).`);
      }
    }
    if (silent) return { status: "missing", details: [...details, ...problems], steps: killSwitchSteps(key, silent) };
    return {
      status: "unknown",
      details: problems,
      steps: [
        `Let the key read the topic: gcloud projects add-iam-policy-binding ${key.project_id} --member serviceAccount:${key.client_email} --role roles/pubsub.viewer`,
        "Or, if a kill switch is subscribed to it, record that: freeweave guard confirm cloudrun",
      ],
    };
  }

  async function status(key: ServiceAccountKey): Promise<SpendGuardStatus> {
    const result = await guard(key);
    const scaling = await scalingWarnings(key);
    return { ...result, details: [...result.details, ...scaling.details], warnings: [...(result.warnings ?? []), ...scaling.warnings] };
  }

  /** Enable the APIs, create the topic and the budget (unless a budget already notifies a topic), then check. */
  async function setup(key: ServiceAccountKey, log: (m: string) => void, extras: SpendGuardExtras = {}): Promise<SpendGuardStatus> {
    const billing = await billingOf(key);
    if (!billing) throw new Error(`${key.project_id} has no billing account linked, so nothing can be charged and there is nothing to guard.`);
    await enableApis(key, GUARD_APIS);

    let budgets: Budget[];
    try {
      budgets = await listBudgets(key, billing);
    } catch (e) {
      throw new Error(`${reason(e)}. ${accessSteps(key, billing, e).join(" ")}`);
    }
    const wired = (await covering(key, budgets)).find((b) => b.notificationsRule?.pubsubTopic);
    if (wired) {
      const topic = wired.notificationsRule!.pubsubTopic!;
      log(`budget "${wired.displayName ?? wired.name}" already notifies ${topic}; left as it is`);
      await killSwitchFor(key, topic, extras, log);
      return status(key);
    }

    const topic = `projects/${key.project_id}/topics/${GUARD_TOPIC}`;
    try {
      await g.put(key, `${PUBSUB}/${topic}`, { labels: { "managed-by": "freeweave" } });
      log(`Pub/Sub topic ${topic} created`);
    } catch (e) {
      if (!isStatus(e, 409)) throw new Error(`${reason(e)}. ${accessSteps(key, billing, e).slice(0, 2).join(" ")}`);
      log(`Pub/Sub topic ${topic} already exists`);
    }

    const notificationsRule = { pubsubTopic: topic, schemaVersion: "1.0" };
    const ours = budgets.find((b) => b.displayName === GUARD_BUDGET);
    try {
      if (ours) {
        await g.patch(key, `${BUDGETS}/${ours.name}?updateMask=notificationsRule`, { notificationsRule });
        log(`budget "${GUARD_BUDGET}" now notifies ${topic}`);
      } else {
        await g.post(key, `${BUDGETS}/billingAccounts/${billing}/budgets`, {
          displayName: GUARD_BUDGET,
          // No budgetFilter: the whole billing account, which the free tier is counted on. No currency code: the
          // billing account's own currency, so 1 is $1, ₩1, …
          amount: { specifiedAmount: { units: "1" } },
          thresholdRules: GUARD_THRESHOLDS.map((thresholdPercent) => ({ thresholdPercent })),
          notificationsRule,
        });
        log(`budget "${GUARD_BUDGET}" created on billing account ${billing}: 1 unit of its currency, e-mails at 1%, 50% and 100%, notifications to ${topic}`);
      }
    } catch (e) {
      throw new Error(`${reason(e)}. ${accessSteps(key, billing, e).slice(0, 1).join(" ")}`);
    }
    await killSwitchFor(key, topic, extras, log);
    return status(key);
  }

  /**
   * Install FreeWeave's kill switch on `topic` when a deployer is lent and nothing else listens there, or when
   * FreeWeave's own is already there (to repair it). A subscriber someone else made is left alone.
   */
  async function killSwitchFor(key: ServiceAccountKey, topic: string, extras: SpendGuardExtras, log: (m: string) => void): Promise<void> {
    if (!extras.deployKillSwitch) {
      log("no kill switch deployed: register Cloudflare (`freeweave keys add cloudflare`) and run setup again, or deploy one yourself");
      return;
    }
    if (!topic.startsWith(`projects/${key.project_id}/`)) {
      log(`the budget notifies ${topic}, in another project: deploy the kill switch there yourself`);
      return;
    }
    const others = (await subscriptionCount(key, topic).catch(() => 0)) - ((await ourKillSwitch(key, topic)) ? 1 : 0);
    if (others > 0) {
      log(`${topic} already has a subscriber that isn't FreeWeave's: left as it is`);
      return;
    }
    await installKillSwitch(key, topic, extras.deployKillSwitch, log);
  }

  return { status, setup };
}
