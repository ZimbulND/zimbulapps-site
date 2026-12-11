# Contact Acknowledgment Email Backend (`commercial/services-preview`)

> **Production Activation Status: BLOCKED.**
> Production activation remains blocked until: (1) hosted Netlify Deploy Preview verification succeeds in `controlled-test` mode, and (2) the quiesced physical-retention procedure below is verified and explicitly approved by the owner.

## Architecture

- **Trigger:** Netlify platform-verified event-triggered function `netlify/functions/contact-acknowledgment.mjs` exporting only `default.formSubmitted(event)` (`@netlify/functions` `FormSubmittedEvent`, documented at https://docs.netlify.com/build/functions/trigger-on-events/#form-events).
- **No public HTTP relay:** The function exports no `fetch` or HTTP `handler`. Netlify generates and verifies a platform JWS signature before invoking `formSubmitted`.
- **Allowed forms:** `contact` (English fixed template) and `contact-fr` (French fixed template). All other form names and non-empty `bot-field` honeypot submissions are ignored.
- **Disabled by default:** Automatic replies remain off unless `AUTO_REPLY_ENABLED` is explicitly set to `"true"`.
- **Fail-closed default mode (`controlled-test`) & preview isolation:**
  - `AUTO_REPLY_MODE` defaults to `"controlled-test"` when unset or empty.
  - In `"controlled-test"` mode, `AUTO_REPLY_TEST_RECIPIENTS` is strictly required (comma-separated, max 10 entries, no wildcards, every entry validated fail-closed). Any unlisted recipient is blocked with `controlled-test-recipient-not-allowed` before touching SMTP or consuming durable quota.
  - Unrestricted `"production"` mode (`AUTO_REPLY_MODE="production"`) is **blocked fail-closed** (`production-mode-requires-production-context`) unless Netlify's runtime `CONTEXT` is strictly `"production"`. Deploy Previews (`deploy-preview`), branch deploys (`branch-deploy`), local dev (`dev`), and unset contexts can never accidentally enter unrestricted production mode.
- **Encrypted authenticated SMTP & sender default:**
  - Authentication (`SMTP_USER` and `SMTP_PASS`) and encrypted transport (implicit TLS on port 465 or mandatory STARTTLS with `requireTLS: true`, `ignoreTLS: false`, `TLSv1.2+`, and certificate validation) are always required. Setting `SMTP_REQUIRE_TLS="false"` or `SMTP_IGNORE_TLS="true"` fails closed.
  - When `SMTP_FROM` is omitted or empty, the sender defaults to `Zimbul Apps <SMTP_USER>` after validating that `SMTP_USER` is a valid email address. If `SMTP_FROM` is omitted and `SMTP_USER` is not a valid email address, configuration fails closed.
- **Fixed templates:** Subject, plain-text body, and HTML body are fixed per language (`en` / `fr`). No user-supplied name, company, qualification field, or message text is interpolated. RFC 3834 loop-prevention headers (`Auto-Submitted: auto-replied`, `X-Auto-Response-Suppress: All, AutoReply, OOF`, `Precedence: bulk`) are attached.
- **Durable deduplication & abuse controls:** Uses `@netlify/blobs` (`getStore({ name: "contact-acknowledgment", consistency: "strong" })`) with atomic conditional writes (`onlyIfNew` and `onlyIfMatch`):
  - **Submission deduplication:** Atomic claim per explicit submission ID (when present) and per SHA-256 submission fingerprint within a 24-hour window (`AUTO_REPLY_DEDUPE_WINDOW_MS`).
  - **Per-recipient cooldown & rolling cap:** Default 24-hour cooldown (`AUTO_REPLY_RECIPIENT_COOLDOWN_MS`) and max 2 acknowledgments per 7 days (`AUTO_REPLY_RECIPIENT_WEEKLY_LIMIT`, `AUTO_REPLY_RECIPIENT_WINDOW_MS`).
  - **Global hourly circuit breaker:** Default max 30 acknowledgments per UTC hour (`AUTO_REPLY_GLOBAL_HOURLY_LIMIT`).
- **Logical expiration vs. physical retention (inline deletion hard-disabled):**
  - `@netlify/blobs` `delete(key)` does **not** support an atomic `onlyIfMatch` ETag condition. Therefore, **inline automatic deletion is removed and hard-disabled** (`AUTO_REPLY_CLEANUP_ON_EVENT="true"` fails closed with `inline-cleanup-disabled`).
  - Deduplication (`sub-id/`, `sub-fp/`), recipient (`rcpt/`), and hourly (`global/`) records expire **logically** when `nowMs` passes their active windows (and carry an `expiresAt` timestamp including a 1-hour grace period).
  - Logical expiration is **not** physical deletion. Records remain physically stored in `@netlify/blobs` (containing only SHA-256 hashes, timestamps, and counts — zero PII) until an operator executes the quiesced retention procedure below.
- **Fail-closed & submission preservation:** Netlify Forms persists verified submissions before triggering `formSubmitted`. Store outages, config errors, and SMTP failures never throw unhandled errors or alter original submissions, and logs contain only hashed prefixes and sanitized codes.

## Safe Quiesced Physical-Retention Procedure (Operator Approval Required)

Because `@netlify/blobs` `delete(key)` lacks atomic conditional deletion, physical cleanup of mutable `sub-id/`, `sub-fp/`, and `rcpt/` records must **only** be run manually under operator-approved quiescence:

1. **Obtain explicit operator approval** for the maintenance window and target Netlify environment.
2. **Quiesce auto-replies:** Set `AUTO_REPLY_ENABLED="false"` in Netlify environment settings and wait until no `formSubmitted` invocations are in flight (confirm in Netlify Function logs).
3. **Run bounded cleanup with explicit approval flags:**
   - Default safe scope (`cleanupExpiredRecords(store, { nowMs, policy, operatorApprovedQuiesced: true })`): deletes only expired immutable `global/<YYYY-MM-DDTHH>` buckets.
   - Mutable key scope (`allowMutableKeyDeletion: true` in addition to `operatorApprovedQuiesced: true`): deletes only logically expired `sub-id/`, `sub-fp/`, and `rcpt/` records strictly past `activeWindow + retentionGraceMs`; active and corrupt/unparseable records are skipped.
4. **Verify & record:** Record sanitized counts (`scanned`, `deleted`, `skippedActive`, `errors`) and confirm active dedupe/rate-limit records remain intact before re-enabling `AUTO_REPLY_ENABLED` (if approved).

## Preview-Only Netlify Configuration Checklist (No Secrets)

Scope **all** variables below to **Deploy Previews only** in Netlify Site Configuration → Environment Variables. Leave Production untouched and `AUTO_REPLY_ENABLED` unset/false in Production.

| Variable | Preview Scope Value | Notes |
| --- | --- | --- |
| `AUTO_REPLY_ENABLED` | `"false"` first, then `"true"` for controlled test | Keep `"false"` for Phase 1; set `"true"` only during active owner test, then return to `"false"`. |
| `AUTO_REPLY_MODE` | `"controlled-test"` (or omit — defaults to `"controlled-test"`) | Never set `"production"` on preview (runtime blocks it fail-closed anyway). |
| `AUTO_REPLY_TEST_RECIPIENTS` | `<owner-en-test-email>,<owner-fr-test-email>` | Use **two distinct** owner-controlled addresses (e.g. plus-aliases `owner+en@...` and `owner+fr@...`) to test EN and FR without hitting the 24-hour per-recipient cooldown. |
| `SMTP_HOST` | `<existing-smtp-host>` | Existing server-side SMTP hostname. |
| `SMTP_PORT` | `"587"` (STARTTLS) or `"465"` (implicit TLS) | Encrypted TLS 1.2+ is mandatory. |
| `SMTP_SECURE` | `"false"` for 587, `"true"` for 465 | `SMTP_REQUIRE_TLS="false"` is rejected fail-closed. |
| `SMTP_USER` | `<existing-smtp-username>` | Also serves as default sender (`Zimbul Apps <SMTP_USER>`) if `SMTP_FROM` is omitted and `SMTP_USER` is a valid email. |
| `SMTP_PASS` | *(configure as secret in Netlify UI only)* | Never commit or share in chat. |
| `SMTP_FROM` | *(optional if `SMTP_USER` is an email)* | Set explicitly only if using a different verified sender mailbox. |
| `SMTP_REPLY_TO` | *(optional)* | Optional Reply-To mailbox, e.g. `contact@zimbulapps.com`. |

## Cooldown-Aware Bilingual Deploy Preview Test Plan

Because the default per-recipient cooldown is **24 hours** (`AUTO_REPLY_RECIPIENT_COOLDOWN_MS = 86400000`) and applies across both `contact` and `contact-fr` for the same recipient email, testing both languages requires planning for cooldown:

1. **Phase 1 — Disabled-by-default check (`AUTO_REPLY_ENABLED` unset or `"false"`):**
   - Submit the English form (`contact`) and French form (`contact-fr`) on the Deploy Preview URL.
   - Verify both submissions appear intact in Netlify Forms and **zero** emails are sent.
2. **Phase 2 — Controlled-test allowlist block (`AUTO_REPLY_ENABLED="true"`, `AUTO_REPLY_MODE="controlled-test"`):**
   - Submit an **unlisted** non-allowlisted address (e.g. a secondary unused alias not in `AUTO_REPLY_TEST_RECIPIENTS`).
   - Verify Netlify Forms preserves the submission, function logs record `outcome: "blocked", reason: "controlled-test-recipient-not-allowed"` (no raw email in logs), and **zero** email is sent.
3. **Phase 3 — English template (`contact`) to `<owner-en-test-email>`:**
   - Submit `contact` using the first allowlisted owner address (`owner+en@...`).
   - Verify receipt of the fixed English template, RFC 3834 headers, zero echoed user text, TLS delivery, and SPF/DKIM/DMARC pass.
4. **Phase 4 — French template (`contact-fr`) to `<owner-fr-test-email>`:**
   - Submit `contact-fr` using the **second distinct** allowlisted owner address (`owner+fr@...`) so it is not blocked by the 24-hour cooldown from Phase 3.
   - Verify receipt of the fixed French template, RFC 3834 headers, zero echoed user text, and sanitized logs.
5. **Phase 5 — Duplicate & cooldown enforcement check:**
   - Re-submit `contact` with the **same** payload to `owner+en@...` → verify blocked as `duplicate-submission` (zero second email, submission preserved in Netlify Forms).
   - Submit `contact-fr` with a **different** message to `owner+en@...` within 24 hours → verify blocked as `recipient-cooldown` (zero email, confirming cross-form per-recipient cooldown enforcement).
6. **Phase 6 — Teardown:**
   - Set `AUTO_REPLY_ENABLED="false"` in Deploy Preview env vars after testing completes. Keep Production disabled and blocked until retention verification and separate owner approval.

## Operational Limitations & What Remains Unverified on Hosted Infrastructure

1. **Hosted Netlify JWS runtime dispatch:** Live Netlify `formSubmitted(event)` invocation and exact hosted `event.data` keys have not been verified on Netlify infrastructure.
2. **Hosted `@netlify/blobs` runtime & quotas:** Live strong-consistency reads/writes, `list`, `delete`, and Netlify plan usage quotas are unverified locally.
3. **Physical retention:** Records grow monotonically in `@netlify/blobs` (hashes/timestamps only, no PII) until the quiesced operator retention procedure is verified and executed. Production activation remains blocked pending that verification.
4. **Live SMTP & DNS alignment:** Live SMTP authentication, TLS 1.2+ certificate validation, default-sender acceptance, and SPF/DKIM/DMARC alignment require hosted Deploy Preview testing.
