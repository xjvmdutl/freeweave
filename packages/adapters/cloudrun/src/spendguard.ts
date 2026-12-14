import { ProviderApiError, type SpendGuardStatus } from "@freeweave/core";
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
 * - Kill switch: code that runs somewhere with permission to unlink billing. FreeWeave doesn't deploy it: a Cloud
 *   Run function would be another image in Artifact Registry's free 0.5 GiB and another build, and a Worker
 *   elsewhere would need a Google key of its own. It checks that something is subscribed to the topic; it can't
 *   read what that subscriber does.
 * - Cloud billing data lags by hours, so a kill switch stops spending soon after the budget is passed, not at 0.
 */

const BUDGETS = "https://billingbudgets.googleapis.com/v1";
const PUBSUB = "https://pubsub.googleapis.com/v1";
const BILLING = "https://cloudbilling.googleapis.com/v1";
const CRM = "https://cloudresourcemanager.googleapis.com/v3";
const RUN = "https://run.googleapis.com/v2";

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
}

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e));
const disabled = (e: unknown) => e instanceof ProviderApiError && /SERVICE_DISABLED|has not been used in project|is disabled/i.test(e.detail);

function amountOf(b: Budget): string {
  const m = b.amount?.specifiedAmount;
  if (m) return `${Number(m.units ?? 0) + (m.nanos ?? 0) / 1e9}${m.currencyCode ? ` ${m.currencyCode}` : ""}`;
  return b.amount?.lastPeriodAmount ? "last month's spend" : "?";
}

export function createSpendGuard({ g, regions, enableApis }: SpendGuardDeps) {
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
  async function setup(key: ServiceAccountKey, log: (m: string) => void): Promise<SpendGuardStatus> {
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
      log(`budget "${wired.displayName ?? wired.name}" already notifies ${wired.notificationsRule!.pubsubTopic}; left as it is`);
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
    return status(key);
  }

  return { status, setup };
}
