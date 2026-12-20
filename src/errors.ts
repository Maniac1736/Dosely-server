import type { ErrorRequestHandler, Response } from "express";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function sendError(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ error: { code, message } });
}

/** Final error handler: never echoes internals or request contents. */
export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (res.headersSent) return;
  if (err instanceof HttpError) {
    sendError(res, err.status, err.code, err.message);
    return;
  }
  // Errors raised by express.json() carry a `type`.
  const type = (err as { type?: string })?.type;
  if (type === "entity.too.large") {
    sendError(res, 400, "image_too_large", "The image is too large. Please use a photo under 3 MB.");
    return;
  }
  if (type === "entity.parse.failed" || type === "encoding.unsupported" || type === "charset.unsupported") {
    sendError(res, 400, "invalid_body", "Request body must be valid JSON.");
    return;
  }
  res.locals.errorName = err instanceof Error ? err.name : "unknown";
  sendError(res, 500, "internal_error", "Something went wrong. Please try again.");
};
