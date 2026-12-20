import type { ErrorRequestHandler, Response } from "express";
import { config } from "./config.js";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Extra fields for the error body, e.g. Gemini's status. */
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export function sendError(
  res: Response,
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): void {
  res.locals.errorCode = code;
  res.status(status).json({ error: { code, ...extra, message } });
}

/**
 * One short line for the request log, e.g. "gemini 404 models/x is not found".
 * Keeps the first line only, removes anything that looks like a key or token, and truncates.
 */
export function shortDetail(text: string): string {
  let line = text.split("\n", 1)[0] ?? "";
  if (config.geminiApiKey) line = line.replaceAll(config.geminiApiKey, "[key]");
  line = line
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[key]")
    .replace(/eyJ[0-9A-Za-z_-]+\.[0-9A-Za-z_-]+\.[0-9A-Za-z_-]*/g, "[token]")
    .replace(/([?&]key=)[^&\s]+/gi, "$1[key]");
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/** Records why a request failed, for the request log only. Never sent to the client. */
export function setErrorDetail(res: Response, detail: string): void {
  res.locals.errorDetail = shortDetail(detail);
}

/** Final error handler: never echoes internals or request contents. */
export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (res.headersSent) return;
  if (err instanceof HttpError) {
    sendError(res, err.status, err.code, err.message, err.extra);
    return;
  }
  // Errors raised by express.json() carry a `type`. Their messages can quote the body, so they are not logged.
  const type = (err as { type?: string })?.type;
  if (type === "entity.too.large") {
    const { length, limit } = err as { length?: number; limit?: number };
    setErrorDetail(res, `body ${length ?? "?"} bytes over limit ${limit ?? "?"}`);
    sendError(res, 413, "too_large", "The image is too large. Please use a smaller photo.");
    return;
  }
  if (type === "entity.parse.failed" || type === "encoding.unsupported" || type === "charset.unsupported") {
    setErrorDetail(res, `body ${type}`);
    sendError(res, 400, "bad_image", "Request body must be valid JSON.");
    return;
  }
  setErrorDetail(res, `internal ${err instanceof Error ? err.name : "unknown"}`);
  sendError(res, 500, "internal_error", "Something went wrong. Please try again.");
};
