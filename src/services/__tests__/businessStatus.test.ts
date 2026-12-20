import { describe, it, expect } from "vitest";
import { decideAccess, addMonths, billingState, isBootstrapAdmin, isExemptPath } from "../businessStatus";

describe("decideAccess", () => {
  it("lets an active business do anything", () => {
    expect(decideAccess("ACTIVE", "POST", "/sales/checkout").allowed).toBe(true);
  });
  it("blocks a pending business everywhere except exempt paths", () => {
    const d = decideAccess("PENDING", "GET", "/products");
    expect(d.allowed).toBe(false);
    if (!d.allowed) expect(d.code).toBe("BUSINESS_PENDING");
    expect(decideAccess("PENDING", "GET", "/business/status").allowed).toBe(true);
    expect(decideAccess("PENDING", "POST", "/auth/refresh").allowed).toBe(true);
  });
  it("makes a suspended business read-only", () => {
    expect(decideAccess("SUSPENDED", "GET", "/reports/sales").allowed).toBe(true);
    const d = decideAccess("SUSPENDED", "POST", "/sales/checkout", "Unpaid");
    expect(d.allowed).toBe(false);
    if (!d.allowed) {
      expect(d.code).toBe("BUSINESS_SUSPENDED");
      expect(d.message).toContain("Unpaid");
    }
  });
  it("keeps admin and webhook paths open", () => {
    for (const p of ["/admin/businesses", "/webhooks/paystack", "/health", "/auth/login"]) expect(isExemptPath(p)).toBe(true);
    expect(isExemptPath("/products")).toBe(false);
  });
});

describe("addMonths", () => {
  it("adds calendar months and clamps month ends", () => {
    expect(addMonths(new Date("2026-11-19T00:00:00Z"), 6).toISOString().slice(0, 10)).toBe("2027-05-19");
    expect(addMonths(new Date("2026-01-31T00:00:00Z"), 1).toISOString().slice(0, 10)).toBe("2026-02-28");
    expect(addMonths(new Date("2026-11-19T00:00:00Z"), 24).toISOString().slice(0, 10)).toBe("2028-11-19");
  });
});

describe("billingState", () => {
  const now = new Date("2026-11-19T12:00:00Z");
  it("classifies paid-until dates", () => {
    expect(billingState(null, now)).toBe("NO_PLAN");
    expect(billingState(new Date("2026-11-18T00:00:00Z"), now)).toBe("OVERDUE");
    expect(billingState(new Date("2026-11-22T00:00:00Z"), now)).toBe("DUE_SOON");
    expect(billingState(new Date("2027-02-01T00:00:00Z"), now)).toBe("PAID");
  });
});

describe("isBootstrapAdmin", () => {
  it("matches emails from the setting, ignoring case and spaces", () => {
    expect(isBootstrapAdmin("Me@Mail.com", " me@mail.com , other@x.com")).toBe(true);
    expect(isBootstrapAdmin("nope@x.com", "me@mail.com")).toBe(false);
    expect(isBootstrapAdmin("me@mail.com", undefined)).toBe(false);
  });
});
