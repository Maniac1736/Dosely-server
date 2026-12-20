import type { RequestHandler } from "express";
import { sendError, setErrorDetail } from "./errors.js";

/** In-memory sliding-window limit per signed-in user (res.locals.uid). */
export function rateLimitPerUser(max: number, windowMs: number): RequestHandler {
  const hits = new Map<string, number[]>();

  // Drop users with no recent requests so memory stays bounded.
  setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [uid, times] of hits) {
      if ((times.at(-1) ?? 0) <= cutoff) hits.delete(uid);
    }
  }, windowMs).unref();

  return (_req, res, next) => {
    const uid = res.locals.uid as string;
    const now = Date.now();
    const recent = (hits.get(uid) ?? []).filter((t) => t > now - windowMs);
    if (recent.length >= max) {
      const retryAfter = Math.ceil((recent[0]! + windowMs - now) / 1000);
      hits.set(uid, recent);
      res.setHeader("Retry-After", String(retryAfter));
      setErrorDetail(res, `rate ${max} per ${windowMs / 1000}s exceeded, retry in ${retryAfter}s`);
      sendError(res, 429, "rate_limited", "Too many prescription scans. Please try again later.");
      return;
    }
    recent.push(now);
    hits.set(uid, recent);
    res.setHeader("RateLimit-Remaining", String(max - recent.length));
    next();
  };
}
