# Dosely server

The backend for the Dosely medicine reminder app. It takes a photo of a prescription, reads it with Google Gemini, and returns the medicines as structured JSON the app can turn into reminders.

- **Live server:** https://dosely-server.deployxa.online ([`/health`](https://dosely-server.deployxa.online/health) returns `{"ok":true,"configured":true}`)
- **App:** [Maniac1736/Dosely](https://github.com/Maniac1736/Dosely), the Expo and React Native app that calls this server

- **Reads, never prescribes.** Gemini is told to transcribe only what is written. It must never invent, suggest or change a medicine or dose. Anything unclear comes back as `null` and is listed in that medicine's `uncertain` list, so the app can ask the user to check it.
- **Checks the model's output.** Every field is validated again on the server. A malformed value becomes `null` and is flagged.
- **Understands Indian prescriptions.** `1-0-1`, `BD`, `TDS`, `HS`, `SOS`, `AC`/`PC`, `x 5 days` and more.
- **Small and private.** One endpoint, Firebase sign-in, a per-user rate limit, and no images or results logged or stored.

Stack: Node.js 22, TypeScript, Express 5, `@google/genai`, `firebase-admin`.

## Contents

- [Quick start](#quick-start)
- [Environment variables](#environment-variables)
- [API](#api)
- [Calling it from the app](#calling-it-from-the-app)
- [Testing with curl](#testing-with-curl)
- [Deploying on Deployxa](#deploying-on-deployxa)
- [Troubleshooting](#troubleshooting)
- [Logging and privacy](#logging-and-privacy)
- [Project layout](#project-layout)

## Quick start

You need Node.js 22.9 or newer.

```bash
npm install
cp .env.example .env     # then set GEMINI_API_KEY
npm run dev              # http://localhost:3000, restarts on file changes
```

Check that it is up and that Gemini answers:

```bash
curl http://localhost:3000/            # {"ok":true,"configured":true}
curl http://localhost:3000/health/ai   # {"ok":true,"model":"gemini-flash-latest"}
```

| Script | What it does |
| --- | --- |
| `npm run dev` | Runs `src/index.ts` with tsx, loads `.env` if present, restarts on changes |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run build` | Compiles to `dist/` |
| `npm start` | Runs `dist/index.js` (production) |

## Environment variables

Copy [`.env.example`](.env.example) to `.env` for local use. On Deployxa, set them in the service settings. Never commit `.env`. It is in `.gitignore`.

| Variable | Must be set | Default | Description |
| --- | --- | --- | --- |
| `GEMINI_API_KEY` | yes | | Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey) |
| `FIREBASE_PROJECT_ID` | yes | | Firebase project whose ID tokens are accepted: `dosely-9ade6` |
| `GEMINI_MODEL` | no | `gemini-flash-latest` | Gemini model. If the API says it doesn't exist, the server switches to `gemini-2.5-flash` and logs a warning |
| `ALLOWED_ORIGINS` | no | none | Comma-separated web origins allowed by CORS, e.g. `https://dosely-9ade6.web.app,http://localhost:8081` |
| `PORT` | no | `3000` | Port to listen on. The server always binds to `0.0.0.0` |

**If a variable is missing, the server still starts.** It logs one line per missing variable, for example `Environment variable GEMINI_API_KEY is not set`. The health check reports `"configured": false`, and the prescription endpoint returns `503 not_configured` until you set the variable and restart.

**No Firebase service account is needed.** ID tokens are checked against Google's public keys and the project ID.

**CORS:** the native apps send no `Origin` header and are always allowed. A browser (the web build) must come from an origin listed in `ALLOWED_ORIGINS`: the exact scheme, host and port, without a trailing slash.

## API

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/` | none | Health check |
| `GET` | `/health` | none | Health check (same as `/`) |
| `GET` | `/health/ai` | none | Tests the Gemini key and model |
| `POST` | `/v1/read-prescription` | Firebase ID token | Reads a prescription photo |

Every response has an `X-Request-Id` header. Quote it when you look something up in the logs.

### `GET /` and `GET /health`

```json
{ "ok": true, "configured": true }
```

Both always return `200` while the process is up, even before the env vars are set. `configured` is `false` while `GEMINI_API_KEY` or `FIREBASE_PROJECT_ID` is missing. Point the platform health check at either path.

### `GET /health/ai`

Sends a tiny text-only request to Gemini, so you can check the key and model without the app. It needs no auth, so it is limited to 5 calls per minute in total.

| Status | Body | Meaning |
| --- | --- | --- |
| `200` | `{ "ok": true, "model": "gemini-flash-latest" }` | The key and model work. `model` is the model actually in use |
| `502` | `{ "ok": false, "code": "gemini_error", "geminiStatus": 400, "model": "..." }` | Gemini refused. See [Troubleshooting](#troubleshooting) for what each `geminiStatus` means |
| `503` | `{ "ok": false, "code": "not_configured" }` | `GEMINI_API_KEY` is not set |
| `429` | `{ "ok": false, "code": "rate_limited" }` | More than 5 calls in a minute. See `Retry-After` |

### `POST /v1/read-prescription`

**Request**

```http
POST /v1/read-prescription
Authorization: Bearer <Firebase ID token>
Content-Type: application/json

{ "imageBase64": "<base64>", "mimeType": "image/jpeg" }
```

- `mimeType` must be `image/jpeg` or `image/png`. The server checks that the bytes really are that type.
- `imageBase64` is the plain base64 file. A `data:image/jpeg;base64,` prefix is also accepted.
- The JSON body can be up to 10 MB, which fits a photo of about 7.5 MB. Smaller photos are faster: about 1600 px on the long side is plenty.

Checks run in this order, and the first one that fails decides the response:

1. Server configured → otherwise `503 not_configured`
2. Valid Firebase ID token → otherwise `401 auth_failed`. The token is checked before the body is read, so anonymous uploads are rejected cheaply.
3. Body is JSON and under 10 MB → otherwise `400 bad_image` or `413 too_large`
4. Under 20 requests for this user in the last hour → otherwise `429 rate_limited`, with a `Retry-After` header. Requests that pass get a `RateLimit-Remaining` header.
5. Valid JPEG or PNG → otherwise `400 bad_image`
6. Gemini reads it → otherwise `502 gemini_error`

**Response** (`200`)

```json
{
  "problem": "Viral fever",
  "doctor": "Dr. A. Sharma",
  "date": "2026-12-20",
  "medicines": [
    {
      "name": "Dolo 650",
      "strength": "650 mg",
      "form": "tablet",
      "amount": "1",
      "food": "after",
      "howOften": { "type": "daily", "interval": null, "weekdays": null },
      "times": ["09:00", "21:00"],
      "durationDays": 5,
      "notes": null,
      "uncertain": []
    }
  ],
  "warnings": []
}
```

| Field | Type | Notes |
| --- | --- | --- |
| `problem` | string or null | Diagnosis or complaint as written |
| `doctor` | string or null | Doctor's name as written |
| `date` | `"YYYY-MM-DD"` or null | Read as day-first (DD/MM/YYYY). `null` with a warning if it is unclear |
| `medicines[].name` | string | As written. A medicine whose name can't be read at all is dropped, and a warning is added |
| `medicines[].strength` | string or null | e.g. `"500 mg"`, `"5 ml"` |
| `medicines[].form` | enum or null | `tablet`, `capsule`, `softgel`, `liquid`, `drops`, `injection`, `other` |
| `medicines[].amount` | string or null | Per dose, e.g. `"1"`, `"1/2"`, `"2 tsp"` |
| `medicines[].food` | enum or null | `before`, `after`, `with`, `any` |
| `medicines[].howOften.type` | enum or null | `daily`, `everyNDays` (uses `interval`), `weekdays` (uses `weekdays`), `asNeeded` |
| `medicines[].howOften.interval` | integer or null | Days between doses, for `everyNDays` only |
| `medicines[].howOften.weekdays` | integer[] or null | For `weekdays` only. `0` is Sunday, `6` is Saturday |
| `medicines[].times` | string[] or null | 24-hour `"HH:mm"`, sorted. Always `null` for `asNeeded` |
| `medicines[].durationDays` | integer or null | `null` if not written or "continue" |
| `medicines[].notes` | string or null | Other instructions written for this medicine |
| `medicines[].uncertain` | string[] | Field names the user must double-check |
| `warnings` | string[] | Readability problems (blurry, cut off, not a prescription). Never medical advice |

**How shorthand is read.** The time slots are morning `09:00`, afternoon `14:00`, night `21:00` and bedtime `22:00`.

| Written | Read as |
| --- | --- |
| `1-0-1` / `1-1-1` / `0-0-1` / `1-0-0` | Morning-afternoon-night pattern → `["09:00","21:00"]` / `["09:00","14:00","21:00"]` / `["21:00"]` / `["09:00"]` |
| `½-0-½` | amount `"1/2"`. If the amounts differ between slots, it goes in `notes` and `amount` is flagged |
| `OD` | once daily → `["09:00"]`, or night if `HS`/night is written |
| `BD` / `BID` | `["09:00","21:00"]` |
| `TDS` / `TID` | `["09:00","14:00","21:00"]` |
| `QID` | `["09:00","14:00","18:00","22:00"]`, always flagged under `uncertain` |
| `HS` | bedtime → `["22:00"]` |
| `SOS` / `PRN` | `howOften.type: "asNeeded"`, `times: null` |
| `AC` / `PC` | `food: "before"` / `food: "after"` |
| `x 5 days`, `for 1 week`, `for 1 month` | `durationDays` 5, 7, 30 |
| Alternate days / weekly / "every Sunday" | `everyNDays` with interval 2 / 7, or `weekdays: [0]` |

`uncertain` always includes `howOften` when no frequency could be read, and `times` when a scheduled medicine has no times. Treat a non-empty `uncertain` list as "show this to the user before saving".

### Errors

Errors from `/v1/read-prescription` and unknown routes look like this:

```json
{ "error": { "code": "gemini_error", "geminiStatus": 404, "message": "We couldn't read the prescription right now. Please try again in a moment." } }
```

`message` is written for end users and can be shown as is. The app should branch on `code`. (`/health/ai` uses the flat `{ "ok": false, "code": ... }` shape shown above.)

| Status | `code` | When |
| --- | --- | --- |
| 400 | `bad_image` | Body isn't valid JSON, `mimeType` is wrong, or the image isn't valid base64 JPEG/PNG |
| 401 | `auth_failed` | ID token missing, malformed, expired, or from another Firebase project |
| 404 | `not_found` | Unknown route |
| 413 | `too_large` | Body over 10 MB |
| 429 | `rate_limited` | More than 20 scans by this user in an hour |
| 502 | `gemini_error` | Gemini failed or returned something unusable. `geminiStatus` is Gemini's HTTP status, or `null` for a timeout (60 s), network error or bad output |
| 503 | `not_configured` | `GEMINI_API_KEY` or `FIREBASE_PROJECT_ID` is not set. The message names which one |
| 500 | `internal_error` | Anything else |

## Calling it from the app

```ts
const token = await auth.currentUser!.getIdToken(); // refreshed automatically when it is near expiry

const res = await fetch(`${API_URL}/v1/read-prescription`, {
  method: "POST",
  headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  body: JSON.stringify({ imageBase64, mimeType: "image/jpeg" }),
});
const body = await res.json();

if (!res.ok) {
  switch (body.error.code) {
    case "auth_failed":  /* sign in again */ break;
    case "rate_limited": /* wait, see res.headers.get("Retry-After") */ break;
    case "too_large":    /* resize the photo and retry */ break;
    default:             /* show body.error.message */
  }
} else {
  // body.medicines: review every medicine with a non-empty `uncertain` list with the user
}
```

With Expo, `ImagePicker.launchCameraAsync({ base64: true, quality: 0.7 })` gives you `asset.base64` directly. Resize big photos first, for example with `expo-image-manipulator`.

## Testing with curl

Health checks:

```bash
curl http://localhost:3000/health
curl http://localhost:3000/health/ai
```

The prescription endpoint needs a Firebase ID token. For a test user with email/password sign-in, get one from the Firebase Auth REST API using the project's **web API key** (Firebase console → Project settings → General):

```bash
TOKEN=$(curl -s "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=$FIREBASE_WEB_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"email":"test@example.com","password":"secret","returnSecureToken":true}' | jq -r .idToken)
```

Then send a photo. The base64 string is too long for a command line, so write the body to a file first:

```bash
# Linux: base64 -w0 rx.jpg     macOS: base64 -i rx.jpg | tr -d '\n'
printf '{"mimeType":"image/jpeg","imageBase64":"%s"}' "$(base64 -w0 rx.jpg)" > body.json

curl -s http://localhost:3000/v1/read-prescription \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  --data @body.json | jq
```

ID tokens expire after an hour. If you get `auth_failed`, fetch a new one.

## Deploying on Deployxa

1. Push this repo to GitHub.
2. In Deployxa, create a new service and connect the GitHub repo, branch `main`.
3. Runtime: **Node.js 22**.
4. Build command: `npm ci && npm run build`. The build needs the dev dependencies (TypeScript), so don't set `NODE_ENV=production` for the install step.
5. Start command: `npm start`.
6. Environment variables: `GEMINI_API_KEY`, `FIREBASE_PROJECT_ID=dosely-9ade6`, and `ALLOWED_ORIGINS` if you have a web build. Optionally `GEMINI_MODEL`. Deployxa provides `PORT`. Without it, the server uses 3000.
7. Health check: Deployxa's default `GET /` on port 3000 works as is. `/health` works too.
8. Deploy, then check:
   - `https://<your-service>/` returns `{"ok":true,"configured":true}`
   - `https://<your-service>/health/ai` returns `{"ok":true,"model":"..."}`

After changing an env var, redeploy or restart the service. Variables are read once, at startup.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Deploy health check fails | The server listens on `0.0.0.0:$PORT` (default 3000) and answers `GET /` with 200. Check the deploy logs for a `"msg":"listening"` line and the port it shows |
| `"configured": false` | A variable is missing. The startup log names it: `Environment variable … is not set` |
| `/health/ai` → `geminiStatus: 400` | Bad API key. Create a new one in Google AI Studio |
| `/health/ai` → `geminiStatus: 403` | The key has no access to the Gemini API, or the API is disabled for its project |
| `/health/ai` → `geminiStatus: 404` | Neither `GEMINI_MODEL` nor the `gemini-2.5-flash` fallback was found. Fix `GEMINI_MODEL` |
| `/health/ai` → `geminiStatus: 429` | Gemini quota used up. Wait or raise the quota |
| Warning `Gemini model "…" not found, using "gemini-2.5-flash"` | `GEMINI_MODEL` is wrong. Scans still work on the fallback, but fix the variable |
| `401 auth_failed`, log says `aud` or `iss` | The token comes from a different Firebase project than `FIREBASE_PROJECT_ID` |
| `401 auth_failed`, log says `id-token-expired` | The app sent an old token. Call `getIdToken()` right before each request |
| Browser console shows a CORS error | Add the page's exact origin to `ALLOWED_ORIGINS`, e.g. `https://dosely-9ade6.web.app` |
| `413 too_large` | Resize or compress the photo before sending |
| Build fails with `tsc: not found` | Dev dependencies weren't installed. See step 4 of the deploy steps |

For any failed request, find its line in the logs by the `X-Request-Id` the response carried. The line includes the error code and a short reason.

## Logging and privacy

Images, results and API keys are never logged or stored. Each request writes one JSON line to stdout:

```json
{"id":"…","user":"3f9a…","method":"POST","path":"/v1/read-prescription","status":200,"ms":2410,"model":"gemini-flash-latest"}
{"id":"…","user":null,"method":"POST","path":"/v1/read-prescription","status":401,"ms":2,"code":"auth_failed","error":"auth id-token-expired: Firebase ID token has expired…"}
```

| Field | Content |
| --- | --- |
| `id` | Request id, also sent as the `X-Request-Id` header |
| `user` | First 16 hex characters of a SHA-256 hash of the Firebase uid, or `null` before sign-in |
| `method`, `path`, `status`, `ms` | The request and how long it took |
| `model` | The Gemini model used, for Gemini calls |
| `code`, `error` | On failure: the error code and a short reason from Firebase or Gemini. Anything that looks like a key or token is removed, and the text is cut to 200 characters |

Other protections: `X-Content-Type-Options: nosniff`, `Cache-Control: no-store` and `Referrer-Policy: no-referrer` on every response, no `X-Powered-By` header, a 90 s request timeout, and instructions telling Gemini to ignore any text in the image that tries to instruct it.

**Rate limits are in memory.** They reset when the server restarts, and each instance counts on its own. That is fine for one instance. If you scale out, move them to a shared store such as Redis.

## Project layout

```text
src/
  index.ts         App setup: request log, security headers, CORS, routes, listen, graceful shutdown
  config.ts        Reads env vars and reports missing ones
  health.ts        GET /, /health, /health/ai
  prescription.ts  POST /v1/read-prescription: input checks, output validation
  gemini.ts        Gemini client, response schema, instructions, model fallback
  auth.ts          Firebase ID token check
  rateLimit.ts     In-memory sliding-window rate limits
  errors.ts        Error responses and safe log details
```
