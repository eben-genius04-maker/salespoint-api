// Pure rules for what a business is allowed to do, given its platform status.
// Kept free of Express/Prisma so it can be unit tested.

export type BusinessStatusValue = "PENDING" | "ACTIVE" | "SUSPENDED";
export const PLANS = ["MONTHLY", "SIX_MONTHS", "YEARLY", "TWO_YEARS"] as const;
export type Plan = (typeof PLANS)[number];

export const PLAN_MONTHS: Record<Plan, number> = { MONTHLY: 1, SIX_MONTHS: 6, YEARLY: 12, TWO_YEARS: 24 };

export type AccessDecision =
  | { allowed: true }
  | { allowed: false; code: "BUSINESS_PENDING" | "BUSINESS_SUSPENDED"; message: string };

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// Paths that always work, whatever the business status, so a pending or
// suspended owner can still see WHY and can sign in or out.
export function isExemptPath(path: string): boolean {
  return (
    path === "/health" ||
    path.startsWith("/auth") ||
    path.startsWith("/admin") ||
    path.startsWith("/webhooks") ||
    path === "/business/status"
  );
}

export function decideAccess(
  status: BusinessStatusValue,
  method: string,
  path: string,
  reason?: string | null
): AccessDecision {
  if (status === "ACTIVE" || isExemptPath(path)) return { allowed: true };
  if (status === "PENDING") {
    return {
      allowed: false,
      code: "BUSINESS_PENDING",
      message: "Your account is waiting for approval. You will be able to use SalesPoint once it is approved.",
    };
  }
  // SUSPENDED: read-only. Looking is allowed, changing is not.
  if (READ_METHODS.has(method.toUpperCase())) return { allowed: true };
  return {
    allowed: false,
    code: "BUSINESS_SUSPENDED",
    message: `This account is suspended${reason ? `: ${reason}` : ""}. You can view records but cannot make changes. Contact LoneWolf Digital Technology Solutions.`,
  };
}

export function addMonths(from: Date, months: number): Date {
  const d = new Date(from.getTime());
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d;
}

export type BillingState = "NO_PLAN" | "PAID" | "DUE_SOON" | "OVERDUE";

// DUE_SOON = paid-until is within 7 days. OVERDUE = paid-until has passed.
export function billingState(paidUntil: Date | null | undefined, now = new Date()): BillingState {
  if (!paidUntil) return "NO_PLAN";
  const ms = paidUntil.getTime() - now.getTime();
  if (ms < 0) return "OVERDUE";
  if (ms <= 7 * 24 * 3600 * 1000) return "DUE_SOON";
  return "PAID";
}

// ADMIN_EMAILS (comma separated) are always platform admins — this is how the
// first admin is created, since nobody can promote themselves in the app.
export function isBootstrapAdmin(email: string, envValue = process.env.ADMIN_EMAILS): boolean {
  if (!envValue) return false;
  const e = email.trim().toLowerCase();
  return envValue.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean).includes(e);
}
