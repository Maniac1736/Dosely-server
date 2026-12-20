import { initializeApp } from "firebase-admin/app";
import { getAuth, type Auth } from "firebase-admin/auth";
import type { RequestHandler } from "express";
import { config } from "./config.js";
import { sendError, setErrorDetail } from "./errors.js";

// Verifying ID tokens only needs the project ID and Google's public keys: no service account.
// Created on first use so the server can start before FIREBASE_PROJECT_ID is set.
let auth: Auth | undefined;
const firebaseAuth = () => (auth ??= getAuth(initializeApp({ projectId: config.firebaseProjectId })));

/** Requires `Authorization: Bearer <Firebase ID token>`; sets res.locals.uid. */
export const requireUser: RequestHandler = async (req, res, next) => {
  const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "");
  if (!match?.[1] || match[1].length > 4096) {
    setErrorDetail(res, req.headers.authorization ? "auth malformed Authorization header" : "auth no token");
    sendError(res, 401, "auth_failed", "Please sign in to continue.");
    return;
  }
  let uid: string;
  try {
    uid = (await firebaseAuth().verifyIdToken(match[1])).uid;
  } catch (err) {
    // Firebase codes look like "auth/id-token-expired"; the message explains, e.g. a wrong "aud" claim.
    const { code, message } = err as { code?: string; message?: string };
    setErrorDetail(res, `auth ${code?.replace(/^auth\//, "") ?? "error"}: ${message ?? ""}`);
    sendError(res, 401, "auth_failed", "Your session has expired. Please sign in again.");
    return;
  }
  res.locals.uid = uid;
  next();
};
