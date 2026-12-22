import type { AdapterMeta } from "@freeweave/core";

/**
 * Resend Free plan: transactional email over HTTPS REST API (bypasses outbound SMTP port blocks on
 * free container hosts), with scoped sending-only API keys and programmatic domain DNS verification.
 *
 * Limits verified 2026-12-23:
 * - https://resend.com/pricing (Free): 3,000 emails/month, 100 emails/day (resets at midnight UTC),
 *   3 verified domains, no credit card required.
 * - https://resend.com/docs/knowledge-base/what-happens-when-i-reach-my-quota: on the Free plan,
 *   reaching the daily (100) or monthly (3,000) quota pauses sending with HTTP 429 rather than
 *   billing overages → no `spend` guard needed.
 * - Regions supported on POST /domains: us-east-1, eu-west-1, sa-east-1, ap-northeast-1.
 *
 * Terms reviewed 2026-12-23: Terms of Service (https://resend.com/legal/terms-of-service) and
 * Acceptable Use Policy (https://resend.com/legal/acceptable-use):
 * - Free plan permits commercial and early-stage SaaS transactional email (password resets,
 *   magic links, receipts, notifications) → commercialAllowed: true. All tiers are bound by strict
 *   opt-in consent and anti-spam rules (no cold outreach, complaint rate < 0.08%, bounce rate < 4%).
 * - Acceptable Use Policy ("Prohibited Account Usage"): "Users are expressly forbidden from creating
 *   or using an account or multiple accounts with the aim of circumventing any quotas or limits
 *   imposed by our service." → intentClause: true.
 */
export const meta: AdapterMeta = {
  id: "resend",
  displayName: "Resend",
  network: "resend",
  layers: ["email"],
  regions: ["us-east", "eu-west", "sa-east", "ap-northeast"],
  customDomains: ["email"],
  quotas: [
    { key: "emailsPerMonth", unit: "emails", period: "month", limit: 3_000, layers: ["email"] },
    { key: "emailsPerDay", unit: "emails", period: "day", limit: 100, layers: ["email"] },
    { key: "domains", unit: "count", period: "none", limit: 3, layers: ["email"] },
  ],
  limitsVerified: true,
  tos: {
    url: "https://resend.com/legal/terms-of-service",
    commercialAllowed: true,
    intentClause: true,
    reviewedAt: "2026-12-23",
  },
  usageApi: "official",
  sources: {
    limits: [
      "https://resend.com/pricing",
      "https://resend.com/docs/knowledge-base/what-happens-when-i-reach-my-quota",
    ],
    terms: [
      "https://resend.com/legal/terms-of-service",
      "https://resend.com/legal/acceptable-use",
    ],
  },
};
