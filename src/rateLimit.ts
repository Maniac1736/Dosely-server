import type { RequestHandler } from "express";
import { sendError, setErrorDetail } from "./errors.js";

type Take = (key: string) => { allowed: true; remaining: number } | { allowed: false; retryAfter: number };

/** In-memory sliding-window counter: at most `max` hits per key in `windowMs`. */
export function slidingWindow(max: number, windowMs: number): Take {
  const hits = new Map<string, number[]>();

  // Drop keys with no recent hits so memory stays bounded.
  setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, times] of hits) {
      if ((times.at(-1) ?? 0) <= cutoff) hits.delete(key);
    }
  }, windowMs).unref();

  return (key) => {
    const now = Date.now();
    const recent = (hits.get(key) ?? []).filter((t) => t > now - windowMs);
    hits.set(key, recent);
    if (recent.length >= max) {
      return { allowed: false, retryAfter: Math.ceil((recent[0]! + windowMs - now) / 1000) };
    }
    recent.push(now);
    return { allowed: true, remaining: max - recent.length };
  };
}

/** Limit per signed-in user (res.locals.uid). */
export function rateLimitPerUser(max: number, windowMs: number): RequestHandler {
  const take = slidingWindow(max, windowMs);
  return (_req, res, next) => {
    const result = take(res.locals.uid as string);
    if (!result.allowed) {
      res.setHeader("Retry-After", String(result.retryAfter));
      setErrorDetail(res, `rate ${max} per ${windowMs / 1000}s exceeded, retry in ${result.retryAfter}s`);
      sendError(res, 429, "rate_limited", "Too many prescription scans. Please try again later.");
      return;
    }
    res.setHeader("RateLimit-Remaining", String(result.remaining));
    next();
  };
}
