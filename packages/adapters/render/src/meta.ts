import type { AdapterMeta } from "@freeweave/core";

/**
 * Render free web services built from a Git repository: a Dockerfile (`runtime: docker`) or Render's
 * native Node.js or Python runtime (`runtime: node` / `python`, with build and start commands). Free
 * instances take Python web services too (https://render.com/docs/free, read 2026-12-08).
 * Deployed for real on 2026-12-08 (`examples/render-native`): FastAPI (pip and uv), Flask (pip and
 * Poetry), Django (WSGI gunicorn) and Express (npm ci); a redeploy's PATCH of the commands took effect,
 * and Render added uv for a uv.lock in a `rootDir` subdirectory.
 *
 * Limits read 2026-12-06 (https://render.com/docs/free):
 * - 750 free instance hours per workspace per calendar month; when they run out every free web
 *   service is suspended until the next month. A spun-down service uses none.
 * - 0.1 CPU / 512 MB RAM, spin-down after 15 minutes without traffic (about a minute to wake),
 *   ephemeral disk, outbound SMTP ports (25, 465, 587) blocked.
 * - Bandwidth and build minutes are included but not published as numbers, so they aren't tracked.
 * - Free-tier behaviour (`freeTier`, read 2026-12-14): "Render spins down a Free web service that goes 15 minutes
 *   without receiving any inbound traffic", and spinning it up again "takes about one minute". Instance hours count
 *   while the service runs, idle time included, until it spins down.
 * Every new service is planned as always on (24 × 30 = 720 h, `perComponent`), so a second
 * service on the same workspace doesn't fit, which is what 750 hours allows.
 *
 * Free Postgres is left out on purpose: it is deleted 30 days after creation, and FreeWeave
 * promises that stateful resources stay put.
 *
 * Terms (Terms of Service last modified 2026-07-10, Acceptable Use Policy 2025-08-22) reviewed 2026-12-06:
 * - https://render.com/docs/free: "Do not use them for production applications."
 *   → commercialAllowed: false (a commercial stack is a production one).
 * - https://render.com/acceptable-use items 3, 7 and 9: no use "for the purpose of evading payment",
 *   no misuse "to avoid payment", no attempt to "bypass, circumvent, or defeat" usage
 *   restrictions → intentClause: true. FreeWeave stays inside one workspace's free hours.
 * - https://render.com/terms §1.4 allows third-party deployment tools acting with the user's API key; their
 *   actions count as the user's own, under the same terms. That is how FreeWeave deploys.
 * - Nothing forbids more workspaces, but the free hours are per workspace, so a second one would only
 *   multiply the free tier: the one-account guard refuses it.
 *
 * No usage API: instance hours are only shown in the dashboard, so quota() estimates them.
 */
export const meta: AdapterMeta = {
  id: "render",
  displayName: "Render",
  network: "render",
  layers: ["backend"],
  runtimes: ["docker", "node", "python"],
  regions: ["us-west", "us-east", "eu-central", "ap-southeast"],
  // Custom domains on web services, free ones included (https://render.com/docs/custom-domains).
  customDomains: ["backend"],
  quotas: [{ key: "instanceHours", unit: "hours", period: "month", limit: 750, layers: ["backend"], perComponent: 720 }],
  limitsVerified: true,
  tos: {
    url: "https://render.com/acceptable-use",
    commercialAllowed: false,
    intentClause: true,
    reviewedAt: "2026-12-06",
  },
  usageApi: "estimated",
  freeTier: [
    {
      layers: ["backend"],
      idleStopMinutes: 15,
      wakeSeconds: 60,
      appStartOnWake: true,
      instance: { vcpu: 0.1, memoryGiB: 0.5, billed: "uptime", quotaKeys: { instanceHours: "instanceHours" } },
    },
  ],
  sources: {
    limits: ["https://render.com/docs/free"],
    terms: ["https://render.com/terms", "https://render.com/acceptable-use"],
  },
};
