import { Request, Response, NextFunction } from "express";
import { prisma } from "../config/prisma";
import { isBootstrapAdmin } from "../services/businessStatus";

// Must run after authenticate(). Checks the database every time (not the token),
// so removing someone's admin flag takes effect straight away.
export async function requirePlatformAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.auth) return res.status(401).json({ error: "Not authenticated" });
  const user = await prisma.user.findUnique({
    where: { id: req.auth.userId },
    select: { isPlatformAdmin: true, isActive: true, email: true },
  });
  if (!user || !user.isActive || !(user.isPlatformAdmin || isBootstrapAdmin(user.email))) {
    return res.status(403).json({ error: "Platform admin access only" });
  }
  next();
}
