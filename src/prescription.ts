import express, { Router, type RequestHandler } from "express";
import { requireUser } from "./auth.js";
import { config } from "./config.js";
import { HttpError, sendError, setErrorDetail } from "./errors.js";
import { GeminiError, currentModel, readPrescriptionImage } from "./gemini.js";
import { rateLimitPerUser } from "./rateLimit.js";

/** JSON body limit. Base64 adds a third, so this fits a photo of about 7.5 MB. */
const BODY_LIMIT = "10mb";
const MAX_BASE64_LENGTH = 10 * 1024 * 1024;
const MAGIC: Record<string, number[]> = {
  "image/jpeg": [0xff, 0xd8, 0xff],
  "image/png": [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
};

const FORMS = ["tablet", "capsule", "softgel", "liquid", "drops", "injection", "other"] as const;
const FOODS = ["before", "after", "with", "any"] as const;
const FREQUENCIES = ["daily", "everyNDays", "weekdays", "asNeeded"] as const;
const FIELDS = ["name", "strength", "form", "amount", "food", "howOften", "times", "durationDays", "notes"];

type Medicine = {
  name: string;
  strength: string | null;
  form: (typeof FORMS)[number] | null;
  amount: string | null;
  food: (typeof FOODS)[number] | null;
  howOften: { type: (typeof FREQUENCIES)[number] | null; interval: number | null; weekdays: number[] | null };
  times: string[] | null;
  durationDays: number | null;
  notes: string | null;
  uncertain: string[];
};

type Prescription = {
  problem: string | null;
  doctor: string | null;
  date: string | null;
  medicines: Medicine[];
  warnings: string[];
};

// ---------- input validation ----------

export function parseImage(body: unknown): { data: string; mimeType: string } | HttpError {
  const bad = (message: string) => new HttpError(400, "bad_image", message);
  if (typeof body !== "object" || body === null) return bad("Request body must be a JSON object.");
  const { imageBase64, mimeType } = body as Record<string, unknown>;
  if (mimeType !== "image/jpeg" && mimeType !== "image/png") return bad('mimeType must be "image/jpeg" or "image/png".');
  if (typeof imageBase64 !== "string" || imageBase64.length === 0) return bad("imageBase64 must be a non-empty string.");

  const data = imageBase64.replace(/^data:image\/(?:jpeg|png);base64,/, "").replace(/\s+/g, "");
  if (data.length > MAX_BASE64_LENGTH) {
    return new HttpError(413, "too_large", "The image is too large. Please use a smaller photo.");
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return bad("imageBase64 is not valid base64.");

  const head = Buffer.from(data.slice(0, 24), "base64");
  if (!MAGIC[mimeType]!.every((byte, i) => head[i] === byte)) return bad(`The image is not a valid ${mimeType} file.`);
  return { data, mimeType };
}

// ---------- output normalization (never trust model output) ----------

const text = (v: unknown, max = 300): string | null =>
  typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;

const oneOf = <T extends string>(v: unknown, options: readonly T[]): T | null =>
  options.includes(v as T) ? (v as T) : null;

const int = (v: unknown, min: number, max: number): number | null =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : null;

function isoDate(v: unknown): string | null {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v) ? v : null;
}

function normalizeMedicine(raw: unknown): Medicine | null {
  if (typeof raw !== "object" || raw === null) return null;
  const m = raw as Record<string, unknown>;
  const name = text(m.name, 120);
  if (!name) return null;

  const uncertain = new Set(
    (Array.isArray(m.uncertain) ? m.uncertain : []).filter((f): f is string => FIELDS.includes(f as string)),
  );
  // Any value present but malformed becomes null and is flagged for the user to check.
  const check = <T>(field: string, rawValue: unknown, value: T | null): T | null => {
    if (value === null && rawValue !== null && rawValue !== undefined) uncertain.add(field);
    return value;
  };

  const ho = (typeof m.howOften === "object" && m.howOften !== null ? m.howOften : {}) as Record<string, unknown>;
  const type = check("howOften", ho.type, oneOf(ho.type, FREQUENCIES));
  const interval = type === "everyNDays" ? check("howOften", ho.interval, int(ho.interval, 1, 365)) : null;
  let weekdays: number[] | null = null;
  if (type === "weekdays") {
    const days = Array.isArray(ho.weekdays) ? ho.weekdays.map((d) => int(d, 0, 6)) : [];
    weekdays = days.length && days.every((d) => d !== null) ? [...new Set(days as number[])].sort((a, b) => a - b) : null;
    if (!weekdays) uncertain.add("howOften");
  }
  if (type === null || (type === "everyNDays" && interval === null)) uncertain.add("howOften");

  let times: string[] | null = null;
  if (Array.isArray(m.times) && type !== "asNeeded") {
    const valid = m.times.filter((t): t is string => typeof t === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(t));
    if (valid.length !== m.times.length) uncertain.add("times");
    times = valid.length ? [...new Set(valid)].sort() : null;
  }
  if (times === null && type !== "asNeeded") uncertain.add("times");

  return {
    name,
    strength: check("strength", m.strength, text(m.strength, 60)),
    form: check("form", m.form, oneOf(m.form, FORMS)),
    amount: check("amount", m.amount, text(m.amount, 60)),
    food: check("food", m.food, oneOf(m.food, FOODS)),
    howOften: { type, interval, weekdays },
    times,
    durationDays: check("durationDays", m.durationDays, int(m.durationDays, 1, 3650)),
    notes: text(m.notes, 500),
    uncertain: FIELDS.filter((f) => uncertain.has(f)),
  };
}

export function normalize(raw: unknown): Prescription {
  const r = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const warnings = (Array.isArray(r.warnings) ? r.warnings : [])
    .map((w) => text(w, 300))
    .filter((w): w is string => w !== null)
    .slice(0, 10);

  const rawMeds = Array.isArray(r.medicines) ? r.medicines.slice(0, 30) : [];
  const medicines = rawMeds.map(normalizeMedicine).filter((m): m is Medicine => m !== null);
  if (medicines.length < rawMeds.length) warnings.push("Some medicines could not be read. Please add them by hand.");

  const date = isoDate(r.date);
  if (!date && r.date) warnings.push("The prescription date could not be read clearly.");

  return { problem: text(r.problem, 200), doctor: text(r.doctor, 120), date, medicines, warnings };
}

// ---------- route ----------

/** 503 until GEMINI_API_KEY and FIREBASE_PROJECT_ID are set. Runs before auth, which needs them. */
const requireConfigured: RequestHandler = (_req, res, next) => {
  if (config.configured) return next();
  setErrorDetail(res, `config missing ${config.missing.join(", ")}`);
  sendError(res, 503, "not_configured", `Server is missing ${config.missing.join(", ")}`);
};

export const prescriptionRouter = Router();

prescriptionRouter.post(
  "/v1/read-prescription",
  requireConfigured,
  requireUser, // authenticate before parsing a large body
  express.json({ limit: BODY_LIMIT }),
  rateLimitPerUser(20, 60 * 60 * 1000),
  async (req, res) => {
    const image = parseImage(req.body);
    if (image instanceof HttpError) {
      sendError(res, image.status, image.code, image.message);
      return;
    }
    try {
      const raw = await readPrescriptionImage(image.data, image.mimeType);
      res.locals.model = currentModel();
      res.json(normalize(raw));
    } catch (err) {
      res.locals.model = currentModel();
      if (!(err instanceof GeminiError)) throw err;
      setErrorDetail(res, err.detail);
      sendError(
        res,
        502,
        "gemini_error",
        "We couldn't read the prescription right now. Please try again in a moment.",
        { geminiStatus: err.status },
      );
    }
  },
);
