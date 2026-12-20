import { Router } from "express";
import { config } from "./config.js";
import { setErrorDetail } from "./errors.js";
import { GeminiError, checkGemini, currentModel } from "./gemini.js";
import { slidingWindow } from "./rateLimit.js";

export const healthRouter = Router();

// Health check for Deployxa: always 200 once the process is up, even before env vars are set.
healthRouter.get(["/", "/health"], (_req, res) => {
  res.json({ ok: true, configured: config.configured });
});

// Tests the Gemini key and model without the app. No auth, so one shared limit for everyone.
const takeAiCheck = slidingWindow(5, 60_000);

healthRouter.get("/health/ai", async (_req, res) => {
  const fail = (status: number, code: string, extra: Record<string, unknown> = {}) => {
    res.locals.errorCode = code;
    res.status(status).json({ ok: false, code, ...extra });
  };

  const limit = takeAiCheck("all");
  if (!limit.allowed) {
    res.setHeader("Retry-After", String(limit.retryAfter));
    setErrorDetail(res, `rate 5 per 60s exceeded, retry in ${limit.retryAfter}s`);
    fail(429, "rate_limited");
    return;
  }
  if (!config.geminiApiKey) {
    setErrorDetail(res, "config missing GEMINI_API_KEY");
    fail(503, "not_configured");
    return;
  }
  try {
    await checkGemini();
    res.locals.model = currentModel();
    res.json({ ok: true, model: currentModel() });
  } catch (err) {
    res.locals.model = currentModel();
    if (!(err instanceof GeminiError)) throw err;
    setErrorDetail(res, err.detail);
    fail(502, "gemini_error", { geminiStatus: err.status, model: currentModel() });
  }
});
