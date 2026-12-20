import { Request, Response, NextFunction } from "express";
import { prisma } from "../config/prisma";
import { verifyAccessToken } from "../utils/jwt";
import { decideAccess, BusinessStatusValue } from "../services/businessStatus";

// Looks up the status of the business behind the bearer token on every request,
// with a short in-memory cache so an approval or suspension takes effect within
// seconds without a database hit on every call.
const TTL_MS = 15_000;
const cache = new Map<string, { status: BusinessStatusValue; reason: string | null; at: number }>();

export function clearBusinessStatusCache(businessId?: string) {
  if (businessId) cache.delete(businessId);
  else cache.clear();
}

export async function getBusinessStatus(businessId: string) {
  const hit = cache.get(businessId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit;
  const b = await prisma.business.findUnique({ where: { id: businessId }, select: { status: true, statusReason: true } });
  if (!b) return null;
  const entry = { status: b.status as BusinessStatusValue, reason: b.statusReason, at: Date.now() };
  cache.set(businessId, entry);
  return entry;
}

// Mounted globally, before the routers. Requests with no valid token pass
// through untouched (authenticate() rejects them later where needed).
export async function enforceBusinessStatus(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) return next();
  let businessId: string;
  try {
    businessId = verifyAccessToken(header.slice(7)).businessId;
  } catch {
    return next();
  }
  const entry = await getBusinessStatus(businessId);
  if (!entry) return next();
  const decision = decideAccess(entry.status, req.method, req.path, entry.reason);
  if (decision.allowed) return next();
  return res.status(403).json({ error: decision.message, code: decision.code, reason: entry.reason });
}
