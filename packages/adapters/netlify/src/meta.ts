import type { AdapterMeta } from "@freeweave/core";

/**
 * Netlify Free (credit-based plan).
 *
 * Limits verified 2026-12-09 (https://www.netlify.com/pricing/,
 * https://docs.netlify.com/manage/accounts-and-billing/billing/billing-for-credit-based-plans/credit-based-pricing-plans/):
 * 300 credits a month, reset each billing cycle, no rollover, no way to buy more on Free. A production deploy
 * costs 15 credits, bandwidth 20 per GB, web requests 2 per 10k, compute 10 per GB-hour. So about 20 deploys a
 * month is the whole budget before any traffic.
 *
 * When the credits run out, every project on the team pauses until the next cycle ("Once your monthly credit
 * allotment is used up for all web projects on your team, all of your web projects (sites/apps) are paused",
 * billing FAQ for credit-based plans). One busy site takes the others down with it, so plan conservatively.
 *
 * Usage: the public API (https://open-api.netlify.com) has no credit or bandwidth usage endpoint, so quota()
 * is not implemented and the planner scores Netlify with reliability "none", like Vercel.
 *
 * Terms reviewed 2026-12-09 (Self-Serve Subscription Agreement, Nov 2026; Acceptable Use Policy):
 * - No commercial restriction on the Free Usage Tier; SSA 2.5(a) and AUP 4 allow building and hosting sites
 *   for third parties, but not reselling the service itself.
 * - SSA 4.1: no charge on the Free Usage Tier; Netlify "may pause the affected Services" past its capacity.
 * - AUP 7 forbids "creating multiple or bulk accounts" (FreeWeave allows one account per provider anyway).
 *   API and CLI access are explicitly allowed.
 * - No clause about use intended to avoid fees or limits → no intent clause.
 */
export const meta: AdapterMeta = {
  id: "netlify",
  displayName: "Netlify",
  network: "netlify",
  layers: ["frontend"],
  regions: ["global-edge"],
  quotas: [{ key: "credits", unit: "credits", period: "month", limit: 300 }],
  limitsVerified: true,
  tos: {
    url: "https://www.netlify.com/legal/self-serve-subscription-agreement/",
    commercialAllowed: true,
    intentClause: false,
    reviewedAt: "2026-12-09",
  },
  usageApi: "none",
  sources: {
    limits: [
      "https://www.netlify.com/pricing/",
      "https://docs.netlify.com/manage/accounts-and-billing/billing/billing-for-credit-based-plans/credit-based-pricing-plans/",
      "https://docs.netlify.com/manage/accounts-and-billing/billing/billing-for-credit-based-plans/billing-faq-for-credit-based-plans/",
    ],
    terms: ["https://www.netlify.com/legal/self-serve-subscription-agreement/", "https://www.netlify.com/legal/acceptable-use-policy/"],
  },
};
