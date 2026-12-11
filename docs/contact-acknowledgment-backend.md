# Contact Acknowledgment Email Backend (`commercial/services-preview`)

## Architecture

- **Trigger:** Netlify platform-verified event-triggered function `netlify/functions/contact-acknowledgment.mjs` exporting only `default.formSubmitted(event)` (`@netlify/functions` `FormSubmittedEvent`, documented at https://docs.netlify.com/build/functions/trigger-on-events/#form-events).
- **No public HTTP relay:** The function exports no `fetch` or HTTP `handler`. Netlify generates and verifies a platform JWS signature before invoking `formSubmitted`.
- **Allowed forms:** `contact` (English fixed template) and `contact-fr` (French fixed template). All other form names and non-empty `bot-field` honeypot submissions are ignored.
- **Disabled by default:** Automatic replies remain off unless `AUTO_REPLY_ENABLED` is explicitly set to `"true"`.
- **Encrypted authenticated SMTP & sender default:**
  - Authentication (`SMTP_USER` and `SMTP_PASS`) and encrypted transport (implicit TLS on port 465 or mandatory STARTTLS with `requireTLS: true` and `TLSv1.2+` certificate validation) are always required. Setting `SMTP_REQUIRE_TLS="false"` or `SMTP_IGNORE_TLS="true"` fails closed.
  - When `SMTP_FROM` is omitted or empty, the sender defaults to `Zimbul Apps <SMTP_USER>` after validating that `SMTP_USER` is a valid email address. If `SMTP_FROM` is omitted and `SMTP_USER` is not a valid email address, configuration fails closed.
- **Fail-closed controlled-test mode:**
  - Setting `AUTO_REPLY_MODE="controlled-test"` restricts delivery strictly to exact email addresses listed in `AUTO_REPLY_TEST_RECIPIENTS` (comma-separated, max 10 entries, no wildcards, every entry validated fail-closed).
  - Unlisted recipients are blocked with `controlled-test-recipient-not-allowed` before touching SMTP or consuming quota. Unknown `AUTO_REPLY_MODE` values or missing/malformed `AUTO_REPLY_TEST_RECIPIENTS` fail closed.
  - `AUTO_REPLY_ENABLED` must still be `"true"` to send even in controlled-test mode.
- **Fixed templates:** Subject, plain-text body, and HTML body are fixed per language (`en` / `fr`). No user-supplied name, company, business qualification field, or message text is interpolated into the outgoing email, preventing phishing/spam reflection. RFC 3834 loop-prevention headers (`Auto-Submitted: auto-replied`, `X-Auto-Response-Suppress: All, AutoReply, OOF`, `Precedence: bulk`) are attached.
- **Durable deduplication, abuse controls & bounded retention:** Uses `@netlify/blobs` (`getStore({ name: "contact-acknowledgment", consistency: "strong" })`) with atomic conditional writes (`onlyIfNew` and `onlyIfMatch`):
  - **Submission deduplication:** Atomic claim per explicit submission ID (when present) and per SHA-256 submission fingerprint within a 24-hour window (`AUTO_REPLY_DEDUPE_WINDOW_MS`).
  - **Per-recipient cooldown & rolling cap:** Default 24-hour cooldown (`AUTO_REPLY_RECIPIENT_COOLDOWN_MS`) and max 2 acknowledgments per 7 days (`AUTO_REPLY_RECIPIENT_WEEKLY_LIMIT`, `AUTO_REPLY_RECIPIENT_WINDOW_MS`).
  - **Global hourly circuit breaker:** Default max 30 acknowledgments per UTC hour (`AUTO_REPLY_GLOBAL_HOURLY_LIMIT`) to protect SMTP sender reputation during distributed form floods.
  - **Bounded retention & safe cleanup:** Every stored record carries an `expiresAt` timestamp equal to its active window plus a safety grace period (`AUTO_REPLY_RETENTION_GRACE_MS`, default 1 hour). `cleanupExpiredRecords` scans at most `AUTO_REPLY_CLEANUP_MAX_SCAN` (default 20) keys and deletes at most `AUTO_REPLY_CLEANUP_MAX_DELETES` (default 10) expired keys per invocation, recomputing active windows + grace before deleting and skipping any active or unparseable record. Cleanup runs best-effort only *after* active guards and delivery so it cannot undermine active deduplication/throttling or fail submission preservation.
- **Fail-closed & submission preservation:** Netlify Forms persists verified submissions before triggering `formSubmitted`. If durable storage is unavailable, configuration is invalid, or SMTP delivery fails, the handler fails closed (sends no email on store/config errors), catches all errors cleanly, logs only a sanitized outcome/reason code, and never modifies or deletes the original Netlify form submission.
- **Privacy-conscious logging & storage:** Neither logs nor Netlify Blobs keys/values store raw recipient email addresses, allowlist entries, submitter names, company/qualification fields, messages, or SMTP credentials. Only SHA-256 hashes (truncated in logs), controlled status/error codes, and numeric cleanup counts are recorded.

## Server-Side Environment Variables (Netlify Site / Deploy Preview Settings)

Never commit credentials or secrets into Git.

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `AUTO_REPLY_ENABLED` | Yes to enable | *(disabled)* | Must be exact string `"true"` to enable sending. |
| `AUTO_REPLY_MODE` | No | `"production"` | `"production"` or `"controlled-test"`. Any other value fails closed. |
| `AUTO_REPLY_TEST_RECIPIENTS` | In `controlled-test` | — | Comma-separated owner test email allowlist (max 10, no wildcards, fail-closed validation). |
| `SMTP_HOST` | When enabled | — | Existing SMTP server hostname. |
| `SMTP_PORT` | No | `465` if `SMTP_SECURE=true`, else `587` | SMTP port (`1`–`65535`). |
| `SMTP_SECURE` | No | `true` for port 465, else `false` | `"true"` for implicit TLS, `"false"` for mandatory STARTTLS (`TLSv1.2+`). |
| `SMTP_USER` | When enabled | — | Existing SMTP username (also default sender when `SMTP_FROM` is omitted and `SMTP_USER` is a valid email). |
| `SMTP_PASS` | When enabled | — | Existing SMTP password (keep secret in Netlify). |
| `SMTP_FROM` | Optional if `SMTP_USER` is an email | `Zimbul Apps <SMTP_USER>` | Explicit verified sender mailbox. |
| `SMTP_REPLY_TO` | No | *(omitted)* | Optional Reply-To mailbox. |
| `AUTO_REPLY_BLOCKED_DOMAINS` | No | *(empty)* | Optional comma-separated additional blocked recipient domains. |
| `AUTO_REPLY_DEDUPE_WINDOW_MS` | No | `86400000` (24h) | Submission deduplication window in ms. |
| `AUTO_REPLY_RECIPIENT_COOLDOWN_MS` | No | `86400000` (24h) | Minimum interval between replies to the same recipient. |
| `AUTO_REPLY_RECIPIENT_WINDOW_MS` | No | `604800000` (7d) | Rolling window for per-recipient cap. |
| `AUTO_REPLY_RECIPIENT_WEEKLY_LIMIT` | No | `2` | Max acknowledgments per recipient in rolling window. |
| `AUTO_REPLY_GLOBAL_HOURLY_LIMIT` | No | `30` | Max total acknowledgments per UTC hour across all recipients. |
| `AUTO_REPLY_RETENTION_GRACE_MS` | No | `3600000` (1h) | Post-window safety grace before a record is eligible for cleanup. |
| `AUTO_REPLY_CLEANUP_ON_EVENT` | No | `"true"` | `"true"` runs a bounded post-event sweep; `"false"` disables inline sweep. |
| `AUTO_REPLY_CLEANUP_MAX_SCAN` | No | `20` | Max keys inspected per cleanup sweep. |
| `AUTO_REPLY_CLEANUP_MAX_DELETES` | No | `10` | Max expired keys deleted per cleanup sweep. |

## Operational Limitations & What Remains Unverified on Hosted Infrastructure

1. **Hosted Netlify JWS runtime dispatch not verified here:** Local tests verify against the documented `@netlify/functions` / `@netlify/types` `FormSubmittedEvent` contract and realistic HTML-derived fixtures, not live Netlify infrastructure. Exact hosted `event.data` key formatting (including whether Netlify preserves `form-name` in `event.data` on live `formSubmitted` events) must be verified on a Netlify Deploy Preview.
2. **Hosted `@netlify/blobs` behavior & delete race window:** Live Netlify Blobs strong-consistency reads/writes, `list({ prefix })`, `delete(key)`, and plan usage quotas have not been exercised on hosted infrastructure. Because `@netlify/blobs` `delete(key)` does not accept an `onlyIfMatch` ETag condition, cleanup enforces a full post-window grace period (`retentionGraceMs`, default 1 hour) before deleting any key. A theoretical concurrent write at the exact millisecond a long-expired `rcpt/` or `sub-` key is being deleted is minimized by the grace buffer; past `global/<UTC-hour>` buckets are immutable once their hour ends.
3. **Live SMTP & DNS alignment:** Real SMTP authentication, TLS 1.2+ certificate validation, default sender acceptance by the SMTP server (`SMTP_USER`), and SPF/DKIM/DMARC alignment require hosted testing with the existing SMTP server.
4. **Transient 4xx SMTP retries:** Failed sends keep their dedupe claim marked `failed` to avoid retry spam storms. Automatic retry on transient 4xx SMTP errors would require a separate reviewed policy.

## Requirements for Owner-Authorized Hosted Deploy Preview Testing

Before enabling in production, an owner with Netlify and SMTP access should test on a nonproduction Deploy Preview only:
1. Keep `AUTO_REPLY_ENABLED` unset or `"false"` first; submit both `contact` and `contact-fr` forms and confirm original submissions appear in Netlify Forms and zero emails are sent.
2. Configure server-side `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS` (and optional `SMTP_FROM` / `SMTP_REPLY_TO`) scoped to Deploy Previews only.
3. Set `AUTO_REPLY_MODE="controlled-test"`, `AUTO_REPLY_TEST_RECIPIENTS="<owner-test-inbox>"`, and `AUTO_REPLY_ENABLED="true"` in Deploy Preview env vars only.
4. Submit an unlisted address (confirm blocked in sanitized logs, original submission preserved, zero email sent), then submit the listed owner test inbox on both `contact` and `contact-fr` (confirm EN/FR fixed templates, RFC 3834 headers, duplicate/cooldown blocking on repeat submit, and no PII in function logs).
5. Disable `AUTO_REPLY_ENABLED` after preview verification until separately approved for production.
