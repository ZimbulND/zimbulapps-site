# Contact Acknowledgment Email Backend (`commercial/services-preview`)

## Architecture

- **Trigger:** Netlify platform-verified event-triggered function `netlify/functions/contact-acknowledgment.mjs` exporting only `default.formSubmitted(event)` (`@netlify/functions` `FormSubmittedEvent`).
- **No public HTTP relay:** The function exports no `fetch` or HTTP `handler`. Netlify verifies its platform JWS signature before invoking `formSubmitted`.
- **Allowed forms:** `contact` (English fixed template) and `contact-fr` (French fixed template). All other form names and non-empty `bot-field` honeypot submissions are ignored.
- **Disabled by default:** Automatic replies remain off unless `AUTO_REPLY_ENABLED` is explicitly set to `"true"`.
- **Fixed templates:** Subject, plain-text body, and HTML body are fixed per language (`en` / `fr`). No user-supplied name, company, or message text is interpolated into the outgoing email, preventing phishing/spam reflection. RFC 3834 loop-prevention headers (`Auto-Submitted: auto-replied`, `X-Auto-Response-Suppress: All, AutoReply, OOF`, `Precedence: bulk`) are attached.
- **Durable deduplication & abuse controls:** Uses `@netlify/blobs` (`getStore({ name: "contact-acknowledgment", consistency: "strong" })`) with atomic conditional writes (`onlyIfNew` and `onlyIfMatch`):
  - **Submission deduplication:** Atomic claim per explicit submission ID (when present) and per SHA-256 submission fingerprint within a 24-hour window (`AUTO_REPLY_DEDUPE_WINDOW_MS`).
  - **Per-recipient cooldown & rolling cap:** Default 24-hour cooldown (`AUTO_REPLY_RECIPIENT_COOLDOWN_MS`) and max 2 acknowledgments per 7 days (`AUTO_REPLY_RECIPIENT_WEEKLY_LIMIT`, `AUTO_REPLY_RECIPIENT_WINDOW_MS`).
  - **Global hourly circuit breaker:** Default max 30 acknowledgments per UTC hour (`AUTO_REPLY_GLOBAL_HOURLY_LIMIT`) to protect SMTP sender reputation during distributed form floods.
  - **Recipient syntax & role blocklist:** Single-address strict validation; rejects header injection/control characters, multi-recipient strings, role/loop local parts (`noreply`, `no-reply`, `mailer-daemon`, `postmaster`, `abuse`, etc., including `+` subaddresses), self-addresses (`SMTP_FROM` / `SMTP_REPLY_TO`), reserved local domains (`.localhost`, `.local`, `.invalid`, `.internal`, `.arpa`), and optional `AUTO_REPLY_BLOCKED_DOMAINS`.
- **Fail-closed & submission preservation:** Netlify Forms persists verified submissions before triggering `formSubmitted`. If durable storage is unavailable, configuration is invalid, or SMTP delivery fails, the handler fails closed (sends no email on store/config errors), catches all errors cleanly, logs only a sanitized outcome/reason code, and never modifies or deletes the original Netlify form submission.
- **No sensitive logs or stored PII:** Neither logs nor Netlify Blobs keys/values store raw recipient email addresses, submitter names, company names, messages, or SMTP credentials. Only SHA-256 hashes (truncated in logs) and controlled status/error codes are recorded.

## Server-Side Environment Variables (Netlify Site / Deploy Preview Settings)

Never commit credentials or secrets into Git. Configure in Netlify environment settings only when ready to test in an isolated Deploy Preview or staging context:

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `AUTO_REPLY_ENABLED` | Yes to enable | *(disabled)* | Must be exact string `"true"` to enable sending. |
| `SMTP_HOST` | When enabled | — | Existing SMTP server hostname. |
| `SMTP_PORT` | No | `465` if `SMTP_SECURE=true`, else `587` | SMTP port (`1`–`65535`). |
| `SMTP_SECURE` | No | `true` for port 465, else `false` | `"true"` for implicit TLS, `"false"` for STARTTLS. |
| `SMTP_REQUIRE_TLS` | No | `"true"` | Enforces TLS (`TLSv1.2+`) and refuses plaintext downgrade. |
| `SMTP_USER` | When enabled | — | Existing SMTP username. |
| `SMTP_PASS` | When enabled | — | Existing SMTP password (keep secret in Netlify). |
| `SMTP_FROM` | When enabled | — | Verified sender mailbox, e.g. `Zimbul Apps <noreply@zimbulapps.com>`. |
| `SMTP_REPLY_TO` | No | *(omitted)* | Optional Reply-To mailbox, e.g. `contact@zimbulapps.com`. |
| `AUTO_REPLY_BLOCKED_DOMAINS` | No | *(empty)* | Optional comma-separated additional blocked recipient domains. |
| `AUTO_REPLY_DEDUPE_WINDOW_MS` | No | `86400000` (24h) | Submission deduplication window in ms. |
| `AUTO_REPLY_RECIPIENT_COOLDOWN_MS` | No | `86400000` (24h) | Minimum interval between replies to the same recipient. |
| `AUTO_REPLY_RECIPIENT_WINDOW_MS` | No | `604800000` (7d) | Rolling window for per-recipient cap. |
| `AUTO_REPLY_RECIPIENT_WEEKLY_LIMIT` | No | `2` | Max acknowledgments per recipient in rolling window. |
| `AUTO_REPLY_GLOBAL_HOURLY_LIMIT` | No | `30` | Max total acknowledgments per UTC hour across all recipients. |

## Local Verification

```sh
npm test
```

Runs the Node built-in test suite using mock SMTP transport and an ETag-accurate mock durable store (zero real emails, zero external network calls, zero secrets).

## Remaining Limitations Before Production Activation

1. **Netlify runtime verification not run here:** Live Netlify platform JWS event dispatch to `export default { formSubmitted(event) }` and `@netlify/blobs` strong-consistency writes must be verified on a Netlify Deploy Preview (PR #4) with `AUTO_REPLY_ENABLED=false` first, then with `AUTO_REPLY_ENABLED=true` against a controlled owner test mailbox.
2. **Netlify plan usage limits:** Netlify Functions and Netlify Blobs are built-in platform primitives (no separate paid add-on required to deploy), but usage counts toward the site's Netlify plan quotas/credits.
3. **SMTP deliverability & DNS alignment:** Real SMTP authentication, TLS certificate validation, and domain SPF/DKIM/DMARC alignment for `SMTP_FROM` are not tested by local mock transport and must be confirmed with the existing SMTP provider.
4. **Submission ID availability:** `@netlify/types` defines `FormSubmittedEvent` as `{ data: Record<string, string> }` without a guaranteed submission ID field. Deduplication therefore relies on both an optional explicit ID (if provided by the runtime) and a SHA-256 fingerprint of `(form-name, email, name, company, message)`.
5. **Retry on transient SMTP failure:** When SMTP fails after claiming a submission fingerprint, the claim is marked `failed` rather than deleted, preventing retry spam storms. If an owner wants automatic retry on transient 4xx SMTP errors, that requires a separate reviewed retry policy.
