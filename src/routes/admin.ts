import { Router } from "express";
import { z } from "zod";
import { prisma } from "../config/prisma";
import { authenticate } from "../middleware/auth";
import { requirePlatformAdmin } from "../middleware/platformAdmin";
import { clearBusinessStatusCache } from "../middleware/businessStatus";
import { recordAudit } from "../utils/audit";
import { PLANS, PLAN_MONTHS, addMonths, billingState, isBootstrapAdmin, Plan } from "../services/businessStatus";

// Platform administration: approve, suspend and manage client businesses.
// NOT tenant-scoped on purpose — platform admins see every business. Every
// route is behind requirePlatformAdmin, which re-checks the database.
const router = Router();
router.use(authenticate, requirePlatformAdmin);

// ---- GET /admin/me ---- lets the web app decide whether to show the Admin menu
router.get("/me", (_req, res) => res.json({ isPlatformAdmin: true }));

// ---- GET /admin/summary ----
router.get("/summary", async (_req, res) => {
  const [grouped, businesses] = await Promise.all([
    prisma.business.groupBy({ by: ["status"], _count: { _all: true } }),
    prisma.business.findMany({ where: { status: "ACTIVE" }, select: { paidUntil: true } }),
  ]);
  const counts = { PENDING: 0, ACTIVE: 0, SUSPENDED: 0 } as Record<string, number>;
  for (const g of grouped) counts[g.status] = g._count._all;
  let dueSoon = 0;
  let overdue = 0;
  for (const b of businesses) {
    const s = billingState(b.paidUntil);
    if (s === "DUE_SOON") dueSoon++;
    if (s === "OVERDUE") overdue++;
  }
  res.json({ ...counts, total: counts.PENDING + counts.ACTIVE + counts.SUSPENDED, dueSoon, overdue });
});

// ---- GET /admin/businesses?status=&q= ----
router.get("/businesses", async (req, res) => {
  const status = typeof req.query.status === "string" ? req.query.status.toUpperCase() : "";
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  const where: Record<string, unknown> = {};
  if (["PENDING", "ACTIVE", "SUSPENDED"].includes(status)) where.status = status;
  if (q) {
    where.OR = [
      { name: { contains: q, mode: "insensitive" } },
      { phone: { contains: q } },
      { users: { some: { email: { contains: q, mode: "insensitive" } } } },
    ];
  }

  const rows = await prisma.business.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: 500,
    select: {
      id: true, name: true, businessType: true, phone: true, status: true, statusReason: true,
      statusChangedAt: true, approvedAt: true, plan: true, paidUntil: true, adminNotes: true, createdAt: true,
      restaurantModeEnabled: true,
      users: { where: { role: "OWNER" }, take: 1, orderBy: { createdAt: "asc" }, select: { name: true, email: true, phone: true } },
      _count: { select: { sales: true, users: { where: { isActive: true } } } },
    },
  });

  const ids = rows.map((r) => r.id);
  const last = ids.length
    ? await prisma.sale.groupBy({ by: ["businessId"], where: { businessId: { in: ids } }, _max: { createdAt: true } })
    : [];
  const lastByBiz = new Map(last.map((l) => [l.businessId, l._max.createdAt]));

  res.json({
    businesses: rows.map((r) => ({
      id: r.id,
      name: r.name,
      businessType: r.businessType,
      kind: r.restaurantModeEnabled ? "restaurant" : "shop",
      status: r.status,
      statusReason: r.statusReason,
      statusChangedAt: r.statusChangedAt,
      approvedAt: r.approvedAt,
      plan: r.plan,
      paidUntil: r.paidUntil,
      billing: billingState(r.paidUntil),
      adminNotes: r.adminNotes,
      createdAt: r.createdAt,
      owner: r.users[0] ?? null,
      stats: { sales: r._count.sales, staff: r._count.users, lastSaleAt: lastByBiz.get(r.id) ?? null },
    })),
  });
});

// ---- PATCH /admin/businesses/:id/status ---- approve / suspend / reactivate
const statusSchema = z.object({
  status: z.enum(["ACTIVE", "SUSPENDED"]),
  reason: z.string().trim().max(300).optional(),
});

router.patch("/businesses/:id/status", async (req, res) => {
  const parsed = statusSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const { status, reason } = parsed.data;
  if (status === "SUSPENDED" && !reason) {
    return res.status(400).json({ error: "Give a reason for suspending (the owner will see it)." });
  }

  const existing = await prisma.business.findUnique({ where: { id: req.params.id }, select: { id: true, status: true, approvedAt: true } });
  if (!existing) return res.status(404).json({ error: "Business not found" });

  // Suspending your own business would lock you out of this panel's data view.
  if (status === "SUSPENDED" && existing.id === req.auth!.businessId) {
    return res.status(400).json({ error: "You cannot suspend your own business." });
  }

  const updated = await prisma.business.update({
    where: { id: existing.id },
    data: {
      status,
      statusReason: status === "SUSPENDED" ? reason : null,
      statusChangedAt: new Date(),
      ...(status === "ACTIVE" && !existing.approvedAt ? { approvedAt: new Date() } : {}),
    },
    select: { id: true, status: true, statusReason: true, approvedAt: true },
  });
  clearBusinessStatusCache(existing.id);

  await recordAudit({
    businessId: existing.id,
    userId: req.auth!.userId,
    action: status === "ACTIVE" ? (existing.status === "PENDING" ? "BUSINESS_APPROVED" : "BUSINESS_REACTIVATED") : "BUSINESS_SUSPENDED",
    entity: "Business",
    entityId: existing.id,
    metadata: { from: existing.status, to: status, reason: reason ?? null },
  });

  res.json({ business: updated });
});

// ---- PATCH /admin/businesses/:id ---- plan, paid-until, notes
const detailsSchema = z
  .object({
    plan: z.enum(PLANS).nullable().optional(),
    paidUntil: z.string().datetime().nullable().optional(),
    adminNotes: z.string().max(2000).nullable().optional(),
    // Convenience: "they just paid for N plan" -> extends paidUntil from the later of now / current paidUntil.
    recordPayment: z.enum(PLANS).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "Nothing to update" });

router.patch("/businesses/:id", async (req, res) => {
  const parsed = detailsSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const d = parsed.data;

  const existing = await prisma.business.findUnique({ where: { id: req.params.id }, select: { id: true, paidUntil: true } });
  if (!existing) return res.status(404).json({ error: "Business not found" });

  const data: Record<string, unknown> = {};
  if (d.plan !== undefined) data.plan = d.plan;
  if (d.adminNotes !== undefined) data.adminNotes = d.adminNotes;
  if (d.paidUntil !== undefined) data.paidUntil = d.paidUntil ? new Date(d.paidUntil) : null;
  if (d.recordPayment) {
    const now = new Date();
    const base = existing.paidUntil && existing.paidUntil > now ? existing.paidUntil : now;
    data.paidUntil = addMonths(base, PLAN_MONTHS[d.recordPayment as Plan]);
    data.plan = d.recordPayment;
  }

  const updated = await prisma.business.update({
    where: { id: existing.id },
    data,
    select: { id: true, plan: true, paidUntil: true, adminNotes: true },
  });

  await recordAudit({
    businessId: existing.id,
    userId: req.auth!.userId,
    action: d.recordPayment ? "SUBSCRIPTION_PAYMENT_RECORDED" : "BUSINESS_ADMIN_UPDATED",
    entity: "Business",
    entityId: existing.id,
    metadata: { plan: updated.plan, paidUntil: updated.paidUntil },
  });

  res.json({ business: { ...updated, billing: billingState(updated.paidUntil) } });
});

// ---- Platform admins ----
router.get("/admins", async (_req, res) => {
  const admins = await prisma.user.findMany({
    where: { isPlatformAdmin: true },
    select: { id: true, name: true, email: true, business: { select: { name: true } } },
    orderBy: { name: "asc" },
  });
  res.json({ admins: admins.map((a) => ({ id: a.id, name: a.name, email: a.email, businessName: a.business.name, fromSettings: isBootstrapAdmin(a.email) })) });
});

const adminEmailSchema = z.object({ email: z.string().email() });

router.post("/admins", async (req, res) => {
  const parsed = adminEmailSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
  const user = await prisma.user.findUnique({ where: { email: parsed.data.email } });
  if (!user) return res.status(404).json({ error: "No account with that email. They must register first." });
  await prisma.user.update({ where: { id: user.id }, data: { isPlatformAdmin: true } });
  await recordAudit({ businessId: user.businessId, userId: req.auth!.userId, action: "PLATFORM_ADMIN_GRANTED", entity: "User", entityId: user.id });
  res.status(201).json({ ok: true });
});

router.delete("/admins/:userId", async (req, res) => {
  if (req.params.userId === req.auth!.userId) return res.status(400).json({ error: "You cannot remove your own admin access." });
  const user = await prisma.user.findUnique({ where: { id: req.params.userId } });
  if (!user) return res.status(404).json({ error: "User not found" });
  if (isBootstrapAdmin(user.email)) return res.status(400).json({ error: "This admin is set in the server settings (ADMIN_EMAILS) and cannot be removed here." });
  await prisma.user.update({ where: { id: user.id }, data: { isPlatformAdmin: false } });
  await recordAudit({ businessId: user.businessId, userId: req.auth!.userId, action: "PLATFORM_ADMIN_REVOKED", entity: "User", entityId: user.id });
  res.json({ ok: true });
});

export default router;
