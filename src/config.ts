// Every variable is read by its literal name so deploy tools can detect them.
const geminiApiKey = process.env.GEMINI_API_KEY?.trim() ?? "";
const firebaseProjectId = process.env.FIREBASE_PROJECT_ID?.trim() ?? "";
const port = Number.parseInt(process.env.PORT ?? "", 10);

/** Names of the variables the prescription endpoint cannot work without. */
const missing: string[] = [];
if (!geminiApiKey) missing.push("GEMINI_API_KEY");
if (!firebaseProjectId) missing.push("FIREBASE_PROJECT_ID");

for (const name of missing) {
  console.error(
    JSON.stringify({
      level: "error",
      msg: `Environment variable ${name} is not set. /v1/read-prescription returns 503 until it is.`,
    }),
  );
}

export const config = {
  port: port > 0 && port < 65536 ? port : 3000,
  geminiApiKey,
  geminiModel: process.env.GEMINI_MODEL?.trim() || "gemini-flash-latest",
  firebaseProjectId,
  allowedOrigins: (process.env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean),
  missing,
  configured: missing.length === 0,
};
