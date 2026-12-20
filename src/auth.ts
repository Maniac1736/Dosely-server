import { initializeApp } from "firebase-admin/app";
import { getAuth, type Auth } from "firebase-admin/auth";
import type { RequestHandler } from "express";
import { config } from "./config.js";
import { sendError } from "./errors.js";

// Verifying ID tokens only needs the project ID and Google's public keys: no service account.
// Created on first use so the server can start before FIREBASE_PROJECT_ID is set.
let auth: Auth | undefined;
const firebaseAuth = () => (auth ??= getAuth(initializeApp({ projectId: config.firebaseProjectId })));

/** Requires `Authorization: Bearer <Firebase ID token>`; sets res.locals.uid. */
export const requireUser: RequestHandler = async (req, res, next) => {
  const match = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "");
  if (!match?.[1] || match[1].length > 4096) {
    sendError(res, 401, "unauthenticated", "Please sign in to continue.");
    return;
  }
  try {
    const decoded = await firebaseAuth().verifyIdToken(match[1]);
    res.locals.uid = decoded.uid;
    next();
  } catch {
    sendError(res, 401, "unauthenticated", "Your session has expired. Please sign in again.");
  }
};
