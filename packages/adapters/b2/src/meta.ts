import type { AdapterMeta } from "@freeweave/core";

/**
 * Backblaze B2 Cloud Storage: S3-compatible object storage, the first 10 GB free.
 *
 * Limits checked 2026-12-08:
 * - https://www.backblaze.com/cloud-storage/pricing: "First 10GB storage is always free"; egress is
 *   free up to three times the average stored amount, then $0.01/GB. Egress is a ratio, not a fixed
 *   number, so it isn't a quota here: a bucket that stays near the 10 GB keeps 30 GB a month.
 * - https://www.backblaze.com/cloud-storage/transaction-pricing: Class A, B and C calls are free
 *   for pay-as-you-go accounts; the native API docs add "Daily transaction caps apply to non-paying
 *   accounts" (403 transaction_cap_exceeded). The cap values for accounts without a card are not
 *   published; they show in the web console under Caps & Alerts, which is also where an owner sets
 *   spending caps (reset daily at 00:00 GMT). Set those caps to $0 to make sure nothing is billed.
 * - https://www.backblaze.com/apidocs/b2-create-bucket.md: 100 buckets per account.
 * - The data region (us-west, us-east, eu-central, ca-east) is chosen at sign-up and applies to the
 *   whole account; deploy reports it from the S3 endpoint.
 * - No API returns stored bytes or transaction counts, so `quota` isn't implemented; the planner uses
 *   each bucket's `expectedSizeGB`.
 *
 * Terms reviewed 2026-12-08: Terms of Service (effective 2026-04-16),
 * https://www.backblaze.com/company/policy/terms-of-service, and the Acceptable Use Policy
 * (effective 2026-04-16), https://www.backblaze.com/company/policy/acceptable-use-policy:
 * - AUP: no attempts to "circumvent ... storage space limits, pricing, or other Service restrictions"
 *   → intentClause: true. FreeWeave uses one account and never spreads data over extra accounts.
 * - AUP: no selling, reselling, renting or leasing a Service without written authorization; ToS Part B
 *   §1: no making Services available to, or using them for the benefit of, anyone other than you.
 *   Storing your own app's files in your own bucket isn't either of those; FreeWeave never offers a
 *   bucket to third parties. No clause bars commercial use of B2 (the "commercial purposes" clause in
 *   Part B §1 is about "unlimited" plans, which B2 isn't) → commercialAllowed: true.
 * - AUP: no sharing accounts and no use that "disproportionately consumes resources"; Part B §5:
 *   Backblaze may change or restrict a Service with reasonable notice, and suspend at once for a breach.
 *   Part A §13: the terms may change "without notice".
 * - Nothing restricts automated use of the B2 API, which is the documented way to manage buckets and keys. *
 * Spend guard: an account with a card on file is billed past the free tier (storage past 10 GB, egress past
 * three times the stored amount). The only cap is Caps & Alerts in the web console: the native API
 * (https://www.backblaze.com/apidocs/introduction-to-the-b2-native-api) has no call that reads or sets caps, and
 * b2_authorize_account doesn't say whether a card is on file. So FreeWeave can't check the guard: the user sets
 * the caps by hand and records it with `freeweave guard confirm b2`.
 */
export const meta: AdapterMeta = {
  id: "b2",
  displayName: "Backblaze B2",
  network: "backblaze",
  layers: ["storage"],
  regions: ["us-west", "us-east", "eu-central", "ca-east"],
  quotas: [
    { key: "storageGB", unit: "GB", period: "none", limit: 10, layers: ["storage"] },
    { key: "buckets", unit: "count", period: "none", limit: 100, layers: ["storage"], perComponent: 1 },
  ],
  limitsVerified: true,
  tos: {
    url: "https://www.backblaze.com/company/policy/terms-of-service",
    commercialAllowed: true,
    intentClause: true,
    reviewedAt: "2026-12-08",
  },
  usageApi: "none",
  spend: {
    canCharge: true,
    guard: "Caps & Alerts at $0",
    manualSteps: [
      "Sign in at https://secure.backblaze.com and open Caps & Alerts.",
      "Set the daily caps for storage, download bandwidth, Class B transactions and Class C transactions to $0, and save.",
      "Optionally add an e-mail or text alert for each cap.",
    ],
  },
  sources: {
    limits: [
      "https://www.backblaze.com/cloud-storage/pricing",
      "https://www.backblaze.com/cloud-storage/transaction-pricing",
      "https://www.backblaze.com/apidocs/b2-create-bucket.md",
    ],
    terms: [
      "https://www.backblaze.com/company/policy/terms-of-service",
      "https://www.backblaze.com/company/policy/acceptable-use-policy",
    ],
  },
};
