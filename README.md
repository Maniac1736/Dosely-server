# Dosely server

A small API for the Dosely app. It takes a photo of a prescription, reads it with Google Gemini and returns the medicines as structured JSON, so the app can set up reminders.

The model is told to transcribe only what is written. It must never invent, suggest or change a medicine or dose. Anything unreadable comes back as `null` and its field name is listed in that medicine's `uncertain` list, so the app can ask the user to check it. The server validates the model's output again before returning it: malformed values become `null` and are flagged.

## Endpoints

### `GET /` and `GET /health`

Both return `200 { "ok": true, "configured": true }`. Use either one for health checks. They return 200 as soon as the process is up. `configured` is `false` while `GEMINI_API_KEY` or `FIREBASE_PROJECT_ID` is missing.

### `GET /health/ai`

Makes a tiny text-only call to Gemini, so you can test the key and model without the app. No auth. Limited to 5 calls per minute in total.

- `200 { "ok": true, "model": "gemini-flash-latest" }`: the key and model work. `model` is the one actually used, which is `gemini-2.5-flash` if `GEMINI_MODEL` was not found.
- `502 { "ok": false, "code": "gemini_error", "geminiStatus": 400, "model": "..." }`: Gemini refused. `400` usually means a bad key, `403` a key without access, `404` an unknown model, `429` quota used up. The log line for the request has Gemini's message.
- `503 { "ok": false, "code": "not_configured" }`: `GEMINI_API_KEY` is not set.
- `429 { "ok": false, "code": "rate_limited" }`: more than 5 calls in a minute.

```bash
curl https://<your-service>/health/ai
```

### `POST /v1/read-prescription`

- **Config:** until `GEMINI_API_KEY` and `FIREBASE_PROJECT_ID` are set, it returns `503 { "error": { "code": "not_configured", "message": "Server is missing GEMINI_API_KEY" } }`. The message names every missing variable.
- **Auth:** `Authorization: Bearer <Firebase ID token>`. Otherwise: `401 auth_failed`.
- **Body:** `{ "imageBase64": "<base64>", "mimeType": "image/jpeg" | "image/png" }`. The JSON body can be up to 10 MB (about a 7.5 MB photo). Bigger: `413 too_large`. A `data:image/...;base64,` prefix is accepted. The server checks that the bytes really are a JPEG or PNG. Anything else: `400 bad_image`.
- **Rate limit:** 20 requests per user per hour, kept in memory. Over the limit: `429` with a `Retry-After` header.
- **Response:**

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

Field notes:

- `howOften.type` is one of `daily`, `everyNDays` (uses `interval`), `weekdays` (uses `weekdays`, where `0` is Sunday and `6` is Saturday) or `asNeeded`.
- `times` are 24-hour `HH:mm`. Time slots: morning `09:00`, afternoon `14:00`, night `21:00`, bedtime `22:00`.
- Indian shorthand is understood: `1-0-1`, `1-1-1`, `0-0-1`, `OD`, `BD`/`BID`, `TDS`/`TID`, `QID`, `HS`, `SOS`, `AC`, `PC`, `x 5 days`, `for 1 week`. `QID` maps to `09:00, 14:00, 18:00, 22:00` and is always flagged under `uncertain`.
- `uncertain` always includes `howOften` when no frequency was read, and `times` when a scheduled medicine has no times.

### Errors

Every error looks like `{ "error": { "code": "...", "message": "..." } }`. The message is written for end users; the app should branch on `code`.

| Status | Code | When |
| --- | --- | --- |
| 400 | `bad_image` | Body is not valid JSON, `mimeType` is wrong, or the image is not valid base64 JPEG/PNG |
| 401 | `auth_failed` | Missing, invalid or expired ID token |
| 404 | `not_found` | Unknown route |
| 413 | `too_large` | Body over 10 MB |
| 429 | `rate_limited` | More than 20 scans in an hour |
| 502 | `gemini_error` | Gemini failed or returned something unusable. `error.geminiStatus` is Gemini's HTTP status, or `null` for a timeout, network error or unusable output |
| 503 | `not_configured` | `GEMINI_API_KEY` or `FIREBASE_PROJECT_ID` is not set |
| 500 | `internal_error` | Anything else |

Example: `{ "error": { "code": "gemini_error", "geminiStatus": 404, "message": "We couldn't read the prescription right now..." } }`.

### Privacy and logging

Images, results and the API key are never logged or stored. Each request logs one JSON line with the request id (also sent back as the `X-Request-Id` header), a SHA-256 hash of the user id, the method, path, status, duration in ms and, for Gemini calls, the model used. On failure it adds the error `code` and a short `error` message from Firebase or Gemini, with anything that looks like a key or token removed:

```json
{"id":"…","user":null,"method":"POST","path":"/v1/read-prescription","status":401,"ms":2,"code":"auth_failed","error":"auth id-token-expired: Firebase ID token has expired…"}
{"id":"…","user":"…","method":"POST","path":"/v1/read-prescription","status":502,"ms":180,"model":"gemini-flash-latest","code":"gemini_error","error":"gemini 404 models/… is not found for API version v1beta…"}
```

To debug an app error, take the `X-Request-Id` from the response and search the logs for it.

## Environment variables

| Name | Needed for scanning | Default | Description |
| --- | --- | --- | --- |
| `GEMINI_API_KEY` | yes | | Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey) |
| `GEMINI_MODEL` | no | `gemini-flash-latest` | Gemini model name. If the API says it does not exist, the server switches to `gemini-2.5-flash` and logs a warning |
| `FIREBASE_PROJECT_ID` | yes | | Firebase project whose ID tokens are accepted (`dosely-9ade6`) |
| `ALLOWED_ORIGINS` | no | none | Comma-separated web origins allowed by CORS, e.g. `https://dosely-9ade6.web.app` |
| `PORT` | no | `3000` | Port to listen on (the server binds to `0.0.0.0`) |

The server starts even when a variable is missing. It logs one line per missing variable, by name, for example `Environment variable GEMINI_API_KEY is not set`, and the prescription endpoint returns 503 until you set it and restart.

No Firebase service account is needed. ID tokens are checked against Google's public keys and the project ID.

CORS: requests with no `Origin` header (the native apps) are allowed. Browser requests must come from an origin in `ALLOWED_ORIGINS`.

Never commit `.env`. It is in `.gitignore`.

## Run locally

Requires Node.js 22 or newer.

```bash
npm install
cp .env.example .env   # then fill in GEMINI_API_KEY
npm run dev            # http://localhost:3000, reloads on change
```

Other scripts:

```bash
npm run typecheck  # tsc --noEmit
npm run build      # compile to dist/
npm start          # run dist/index.js
```

## Test with curl

```bash
curl http://localhost:3000/health
```

To call the prescription endpoint you need a Firebase ID token. In the app, get one with `await auth.currentUser.getIdToken()`. For a test user with email and password sign-in, you can also get one from the Firebase Auth REST API, using the project's web API key:

```bash
TOKEN=$(curl -s "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=$FIREBASE_WEB_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"email":"test@example.com","password":"secret","returnSecureToken":true}' | jq -r .idToken)
```

Then send a photo. Write the body to a file, because the base64 string is too long for a command line:

```bash
# Linux: base64 -w0 rx.jpg | macOS: base64 -i rx.jpg | tr -d '\n'
printf '{"mimeType":"image/jpeg","imageBase64":"%s"}' "$(base64 -w0 rx.jpg)" > body.json

curl -s http://localhost:3000/v1/read-prescription \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  --data @body.json | jq
```

## Deploy on Deployxa

1. Push this repo to GitHub.
2. In Deployxa, create a new service and connect the GitHub repo (branch `main`).
3. Set the runtime to Node.js 22.
4. Build command: `npm ci && npm run build`. The build needs dev dependencies (TypeScript), so don't set `NODE_ENV=production` for the install step.
5. Start command: `npm start`.
6. Set the environment variables `GEMINI_API_KEY`, `FIREBASE_PROJECT_ID=dosely-9ade6`, `ALLOWED_ORIGINS` and, if you want, `GEMINI_MODEL`. Deployxa provides `PORT`.
7. Health check: Deployxa's default `GET /` on port 3000 works. `/health` works too.
8. Deploy, then check `https://<your-service>/` returns `{"ok":true,"configured":true}`. If `configured` is `false`, the deploy logs name the missing variable.
9. Check `https://<your-service>/health/ai` returns `{"ok":true,"model":"..."}`. If not, `geminiStatus` and the log line say why.

The rate limit is kept in memory, so it resets on restart and counts each instance separately. That is fine for one instance. If you run several, move it to a shared store such as Redis.
