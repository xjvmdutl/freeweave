import type { AdapterMeta } from "@freeweave/core";

/**
 * Brevo (formerly Sendinblue) Free plan: transactional email via HTTPS REST API v3 (or SMTP relay),
 * up to 300 emails/day with no monthly cap or credit card required.
 *
 * Limits verified 2026-12-23:
 * - https://www.brevo.com/pricing/ and
 *   https://help.brevo.com/hc/en-us/articles/209462765-What-are-the-limits-of-the-Free-plan:
 *   Free plan allows 300 emails/day (transactional + marketing combined), resetting daily (unused
 *   emails do not roll over). Excess transactional emails up to 1,000 are queued for retry and
 *   further excess is dropped rather than billed → no `spend` guard needed.
 * - Custom sender domains can be authenticated on the Free plan via DKIM/DMARC/verification TXT records.
 * - Free plan outgoing emails carry "Sent with Brevo" branding.
 *
 * Terms reviewed 2026-12-23: General Terms and Conditions of Use (https://www.brevo.com/legal/termsofuse/):
 * - Section 1.3: services are expressly intended for professional/commercial activity →
 *   commercialAllowed: true.
 * - Appendix 7 (Acceptable Use Policy / Anti-Spam) and platform integrity rules enforce zero-tolerance
 *   anti-spam (opt-in recipients only) and prohibit creating duplicate accounts to circumvent the
 *   300 emails/day Free plan cap → intentClause: true.
 */
export const meta: AdapterMeta = {
  id: "brevo",
  displayName: "Brevo",
  network: "brevo",
  layers: ["email"],
  regions: ["eu-west", "us-east"],
  customDomains: ["email"],
  quotas: [
    { key: "emailsPerDay", unit: "emails", period: "day", limit: 300, layers: ["email"] },
  ],
  limitsVerified: true,
  tos: {
    url: "https://www.brevo.com/legal/termsofuse/",
    commercialAllowed: true,
    intentClause: true,
    reviewedAt: "2026-12-23",
  },
  usageApi: "official",
  sources: {
    limits: [
      "https://www.brevo.com/pricing/",
      "https://help.brevo.com/hc/en-us/articles/209462765-What-are-the-limits-of-the-Free-plan",
    ],
    terms: ["https://www.brevo.com/legal/termsofuse/"],
  },
};
