import type { AdapterMeta } from "@freeweave/core";

/**
 * Render free web services: Docker images built from a Git repository.
 *
 * Limits read 2026-12-06 (https://render.com/docs/free):
 * - 750 free instance hours per workspace per calendar month; when they run out every free web
 *   service is suspended until the next month. A spun-down service uses none.
 * - 0.1 CPU / 512 MB RAM, spin-down after 15 minutes without traffic (about a minute to wake),
 *   ephemeral disk, outbound SMTP ports (25, 465, 587) blocked.
 * - Bandwidth and build minutes are included but not published as numbers, so they aren't tracked.
 * Every new service is planned as always on (24 × 30 = 720 h, `perComponent`), so a second
 * service on the same workspace doesn't fit, which is what 750 hours allows.
 *
 * Free Postgres is left out on purpose: it is deleted 30 days after creation, and FreeWeave
 * promises that stateful resources stay put.
 *
 * Terms read 2026-12-06, not yet reviewed by a maintainer:
 * - https://render.com/docs/free: "Do not use them for production applications."
 *   → commercialAllowed: false (a commercial stack is a production one).
 * - https://render.com/acceptable-use items 3, 7 and 9: no use "for the purpose of evading payment",
 *   no misuse "to avoid payment", no attempt to "bypass, circumvent, or defeat" usage
 *   restrictions → intentClause: true.
 * - https://render.com/terms: nothing on multiple accounts; the one-account guard applies anyway.
 *
 * No usage API: instance hours are only shown in the dashboard, so quota() estimates them.
 */
export const meta: AdapterMeta = {
  id: "render",
  displayName: "Render",
  network: "render",
  layers: ["backend"],
  runtimes: ["docker"],
  regions: ["us-west", "us-east", "eu-central", "ap-southeast"],
  quotas: [{ key: "instanceHours", unit: "hours", period: "month", limit: 750, layers: ["backend"], perComponent: 720 }],
  limitsVerified: true,
  tos: {
    url: "https://render.com/acceptable-use",
    commercialAllowed: false,
    intentClause: true,
    reviewedAt: null,
  },
  usageApi: "estimated",
  sources: {
    limits: ["https://render.com/docs/free"],
    terms: ["https://render.com/terms", "https://render.com/acceptable-use"],
  },
};
