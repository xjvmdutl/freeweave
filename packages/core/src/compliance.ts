import type { AccountIdentity, AdapterMeta, RelocationRecord } from "./types.js";

/** Days a component may not return to a provider it left. */
export const PING_PONG_DAYS = 30;

/** Days after which a ToS review is considered stale. */
export const TOS_REVIEW_STALE_DAYS = 90;

export class ComplianceError extends Error {
  constructor(
    readonly code: "one-account" | "commercial" | "ping-pong",
    message: string,
  ) {
    super(message);
    this.name = "ComplianceError";
  }
}

/**
 * Hard guard: one account per provider. Registering a key that belongs to a
 * different account on an already-registered provider is refused — FreeWeave
 * never multiplies a provider's free tier across accounts.
 *
 * Returns the updated provider → accountId map.
 */
export function registerAccount(
  accounts: Readonly<Record<string, string>>,
  identity: AccountIdentity,
): Record<string, string> {
  const existing = accounts[identity.provider];
  if (existing !== undefined && existing !== identity.accountId) {
    throw new ComplianceError(
      "one-account",
      `A ${identity.provider} key for account "${existing}" is already registered. ` +
        `FreeWeave allows one account per provider; remove the old key before adding another account.`,
    );
  }
  return { ...accounts, [identity.provider]: identity.accountId };
}

/** Is this provider allowed for the stack's usage type? */
export function commercialCheck(meta: AdapterMeta, usage: "personal" | "commercial"): string | null {
  if (usage === "commercial" && !meta.tos.commercialAllowed) {
    return meta.tos.reviewedAt
      ? `${meta.displayName}'s free plan does not allow commercial use`
      : `${meta.displayName}'s terms are not reviewed yet; treated as non-commercial`;
  }
  return null;
}

/**
 * Ping-pong guard: a component that left a provider cannot go back to it
 * within PING_PONG_DAYS. Returns a reason string when blocked.
 */
export function pingPongCheck(
  component: string,
  provider: string,
  history: readonly RelocationRecord[],
  now: Date,
): string | null {
  const windowMs = PING_PONG_DAYS * 24 * 60 * 60 * 1000;
  const left = history.find(
    (h) => h.component === component && h.from === provider && now.getTime() - Date.parse(h.at) < windowMs,
  );
  return left ? `left ${provider} on ${left.at.slice(0, 10)}; cannot return within ${PING_PONG_DAYS} days` : null;
}

/** May the planner move this component off the provider without a human? */
export function autoRelocationAllowed(meta: AdapterMeta, layer: string): boolean {
  const stateless = layer === "frontend" || layer === "backend";
  return stateless && !meta.tos.intentClause;
}

/** Problems `freeweave doctor` should report for an adapter's ToS metadata. */
export function tosReviewIssues(meta: AdapterMeta, now: Date): string[] {
  const issues: string[] = [];
  if (!meta.tos.reviewedAt) {
    issues.push(`${meta.displayName}: terms never reviewed (${meta.tos.url})`);
  } else {
    const ageDays = (now.getTime() - Date.parse(meta.tos.reviewedAt)) / 86_400_000;
    if (ageDays > TOS_REVIEW_STALE_DAYS) {
      issues.push(`${meta.displayName}: terms last reviewed ${Math.floor(ageDays)} days ago (${meta.tos.url})`);
    }
  }
  if (!meta.limitsVerified) {
    issues.push(`${meta.displayName}: free-tier limits are unverified placeholders`);
  }
  return issues;
}
