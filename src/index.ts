import { createHash, randomUUID } from "node:crypto";
import cors from "cors";
import express, { type RequestHandler } from "express";
import { config } from "./config.js";
import { errorHandler, sendError } from "./errors.js";
import { prescriptionRouter } from "./prescription.js";

const app = express();
app.disable("x-powered-by");

/**
 * One line per request: id, hashed user id, status, duration, and on failure the error code and a
 * short upstream message (Firebase or Gemini). Never bodies, results or keys.
 */
const requestLog: RequestHandler = (req, res, next) => {
  const id = randomUUID();
  const start = process.hrtime.bigint();
  res.setHeader("X-Request-Id", id);
  res.on("finish", () => {
    const uid = res.locals.uid as string | undefined;
    console.log(
      JSON.stringify({
        id,
        user: uid ? createHash("sha256").update(uid).digest("hex").slice(0, 16) : null,
        method: req.method,
        path: req.path,
        status: res.statusCode,
        ms: Number((process.hrtime.bigint() - start) / 1_000_000n),
        ...(res.locals.model ? { model: res.locals.model } : {}),
        ...(res.locals.errorCode ? { code: res.locals.errorCode } : {}),
        ...(res.locals.errorDetail ? { error: res.locals.errorDetail } : {}),
      }),
    );
  });
  next();
};

const securityHeaders: RequestHandler = (_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
};

app.use(requestLog, securityHeaders);
app.use(
  cors({
    // Native apps send no Origin header and are allowed; browsers must be on the list.
    origin: (origin, cb) => cb(null, !origin || config.allowedOrigins.includes(origin)),
    methods: ["GET", "POST"],
    allowedHeaders: ["Authorization", "Content-Type"],
    exposedHeaders: ["X-Request-Id"],
    maxAge: 600,
  }),
);

// Health check for Deployxa: always 200 once the process is up, even before env vars are set.
app.get(["/", "/health"], (_req, res) => {
  res.json({ ok: true, configured: config.configured });
});

app.use(prescriptionRouter);

app.use((_req, res) => sendError(res, 404, "not_found", "Not found."));
app.use(errorHandler);

const server = app.listen(config.port, "0.0.0.0", () => {
  console.log(
    JSON.stringify({
      msg: "listening",
      host: "0.0.0.0",
      port: config.port,
      configured: config.configured,
      model: config.geminiModel,
    }),
  );
});
server.requestTimeout = 90_000;

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
