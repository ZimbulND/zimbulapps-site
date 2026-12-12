# Contact Acknowledgment Email Backend (`commercial/services-preview`)

> **Production Activation Status: BLOCKED.**
> Production activation remains blocked until: (1) hosted acceptance verification succeeds on this exact successor SHA (starting disabled by default), (2) the owner approves a fixed retention period and verifies the quiesced physical-retention procedure on a non-production preview, and (3) the owner gives explicit separate approval for merge and production activation.

## Architecture & Trust Boundaries

- **Trigger (Event Authentication):** Netlify platform-verified event-triggered function `netlify/functions/contact-acknowledgment.mjs` exporting only `default.formSubmitted(event)` (`@netlify/functions` `FormSubmittedEvent`, documented at https://docs.netlify.com/build/functions/trigger-on-events/#form-events). No public HTTP `fetch` handler is exported; Netlify generates and verifies a platform JWS signature before invoking `formSubmitted`.
- **Form Identification Trust Boundary (F2):**
  - `@netlify/types` defines `FormSubmittedEvent` strictly as `{ data: Record<string, string> }`, and Netlify Forms strips the reserved `form-name` intake field from `event.data` on `formSubmitted`.
  - `extractSubmission` prefers platform-supplied metadata (`event.formName`, `event.form_name`, `event.payload.form_name`, `data["form-name"]`, `data.form_name`) whenever available, and otherwise reads our non-reserved hidden HTML field `contact-form-id` (`contact` for EN, `contact-fr` for FR).
  - **Explicit trust caveat:** `contact-form-id` is a **browser-submitted field, not platform-authoritative**. A tampered browser POST to an allowed Netlify form could alter `contact-form-id` to select `en` vs `fr`. This residual risk is bounded by: (a) failing closed on any disagreement between platform metadata and `contact-form-id` (`conflicting-form-id`), (b) requiring non-empty `name`, `email`, and `message`, (c) fixed non-interpolated EN/FR templates, (d) Netlify JWS event authentication + honeypot (`netlify-honeypot="bot-field"`), and (e) optional `AUTO_REPLY_REQUIRE_PLATFORM_FORM_ID="true"` to fail closed (`platform-form-id-required`) if platform metadata is absent. Logs record `formIdTrust: "platform"` vs `"browser-field"`.
- **Runtime Context Verification (F9):**
  - `resolveDeployContext` reads both Netlify's documented runtime `Netlify.env.get("CONTEXT")` and `process.env.CONTEXT`, failing closed (`deploy-context-conflict`) if both are present and disagree.
  - `AUTO_REPLY_MODE` defaults to `"controlled-test"`. Unrestricted `"production"` mode is blocked fail-closed (`production-mode-requires-production-context`) unless the verified deploy context is strictly `"production"`. Logs record `deployContext` and `deployContextSource` (`"both-agree"`, `"netlify-env"`, `"process-env"`, or `"unset"`).
- **Disabled by Default & Fail-Closed SMTP:**
  - Automatic replies remain disabled unless `AUTO_REPLY_ENABLED === "true"`. Disabled invocations emit a privacy-safe diagnostic `{ outcome: "disabled", deployContext, deployContextSource }` with zero PII or secrets.
  - Authenticated encrypted SMTP (TLS 1.2+ via implicit TLS on 465 or mandatory STARTTLS on 587) is required; `SMTP_REQUIRE_TLS="false"` and `SMTP_IGNORE_TLS="true"` fail closed.
- **Durable Store CAS & Missing-ETag Protection (F3):**
  - Uses `@netlify/blobs` (`getStore({ name: "contact-acknowledgment", consistency: "strong" })`) with atomic `onlyIfNew` / `onlyIfMatch`.
  - Every CAS update (`claimSubmissionKey`, `reserveRecipientSlot`, `reserveGlobalHourlySlot`) verifies a non-empty string ETag and fails closed with `store-missing-etag` if an existing record lacks a valid ETag (preventing silent degradation to unconditional overwrites).
- **Safe Cooldown, Deduplication & Abuse Controls (F8):**
  - **Submission preservation:** Netlify Forms persists verified submissions and delivers internal Zimbul Apps notifications *before* `formSubmitted` runs. Suppression (`duplicate`, `rate-limited`, `blocked`) or errors never alter, delay, or drop original submissions and never throw unhandled errors.
  - **Cross-form per-recipient cooldown:** Default 24-hour cooldown (`AUTO_REPLY_RECIPIENT_COOLDOWN_MS`) and max 2 acknowledgments per 7 days (`AUTO_REPLY_RECIPIENT_WEEKLY_LIMIT`, `AUTO_REPLY_RECIPIENT_WINDOW_MS`) apply across both `contact` and `contact-fr` for the same normalized email address, preventing bilingual inbox-bombing bypass.
  - **Deduplication & global breaker:** 24-hour submission dedupe (`sub-id/`, `sub-fp/`) and default 30/UTC-hour global cap (`global/`). After active windows expire logically, legitimate follow-up inquiries receive acknowledgments again.

## Privacy, Pseudonymity & Keyed Hashing Assessment (F5 & F6)

- **Pseudonymous, not anonymous:** SHA-256 hashes stored in `@netlify/blobs` keys (`rcpt/`, `sub-fp/`, `sub-id/`) and logged as 12-character prefixes (`recipientHashPrefix`, `submissionHashPrefix`) are **pseudonymous**, not anonymous, because email addresses have low entropy and can be matched via offline dictionary lookup if Blobs or logs are ever disclosed. No raw email addresses, form payloads, or secrets are written to Blobs or logs.
- **Keyed Hashing (`HMAC-SHA256`) Assessment (F6 — No Secret Provisioned Yet):**
  - *Benefit:* Replacing unsalted `SHA-256` with `HMAC-SHA256(AUTO_REPLY_HASH_PEPPER, value)` using a 32-byte random secret prevents offline email-matching against disclosed Blobs or logs.
  - *Migration & rotation implications:* Introducing or rotating `AUTO_REPLY_HASH_PEPPER` changes every derived `rcpt/` and `sub-fp/` key. Without dual-read support (`current` + `previous` pepper over a 7-day transition window matching `max(dedupeWindowMs, recipientWindowMs)`), rotation temporarily resets active cooldown/weekly/dedupe state. Rotation should therefore either use a 7-day dual-key read window or occur during an operator-approved quiesced maintenance window with accepted cooldown reset. No pepper secret is provisioned in this remediation.

## Bounded Fair Retention Maintenance & Owner Proposal (F4)

- **Inline deletion remains hard-disabled:** `AUTO_REPLY_CLEANUP_ON_EVENT="true"` fails closed (`inline-cleanup-disabled`) because `@netlify/blobs` `delete(key)` is non-conditional.
- **Bounded, fair, resumable operator maintenance (`cleanupExpiredRecords`):**
  - Requires `operatorApprovedQuiesced: true` (fails closed otherwise).
  - Supports `dryRun: true` (reports `eligible` without deleting).
  - Allocates `maxScan` fairly across all active prefixes (`byPrefix` per-prefix budgets) so active records under `sub-id/` or `sub-fp/` cannot starve `rcpt/` or `global/`.
  - Supports `cursors` input and returns `nextCursors` + `hasMore` for resumable pagination across bounded runs.
- **Proposed Retention Period for Owner Review:**
  - **Recommended proposal:** **30 days** from last activity (safely exceeds the 7-day rolling recipient window + 24-hour dedupe/cooldown + 1-hour grace while keeping pseudonymous hash retention tightly bounded and simple to disclose in the EN/FR Privacy Policy once approved).
  - *Alternatives for owner choice:* 14 days (minimum practical operational buffer) or 90 days (quarterly maintenance cadence).
- **Preview-Only Retention Verification Plan (Not Yet Executed — No Live Deletion Performed):**
  1. Ensure Deploy Preview `AUTO_REPLY_ENABLED="false"` and confirm no `formSubmitted` invocations are in flight.
  2. Run `cleanupExpiredRecords(store, { nowMs, policy, operatorApprovedQuiesced: true, allowMutableKeyDeletion: true, dryRun: true })` against the preview Blobs store and record sanitized `byPrefix`, `scanned`, `eligible`, `skippedActive`, `hasMore`.
  3. After windows expire on preview test records, run one bounded non-dry-run pass (`dryRun: false`, `maxScan: 20`, `maxDeletes: 10`), confirm `deleted` matches expired preview keys and `skippedActive` protects active keys, and follow `nextCursors` if `hasMore` is true.

## Verification Evidence: Mocked Tests vs. Hosted Evidence & Lockfile Count (F1 & F10)

- **Lockfile count (F10):** `package-lock.json` contains **53 lock entries across 50 unique `package@version` pairs** (3 nested entries, e.g. `@opentelemetry/core@2.9.0`), all verified 50/50 against `https://registry.npmjs.org` with zero internal registry URLs.
- **Local automated checks (mocked `@netlify/blobs` & mocked SMTP):**
  - Clean public-registry `npm ci` (`53 packages`), `node --check` on all 4 Netlify function modules, and `npm test` (independent of host; covers F2, F3, F4, F5, F7, F9 and all prior safety controls).
- **Earlier hosted Deploy Preview evidence (PR 6 SHA `960db105061145d76a06637d3023d37deb8dea17` — predates this remediation SHA):**
  - EN sent `19:27` (req `458be7dc`, hash `4958c88c833b`) and FR sent `20:13:43` (req `c485f58a`, distinct hash `0d31ab604945`), inbox screenshots confirmed for both; live cooldown (`rate-limited`), `duplicate`, unauthorized recipient (`controlled-test-recipient-not-allowed`), and `blocked-self-address` observed.
  - Owner disabled preview sending (`AUTO_REPLY_ENABLED="false"`) and redeployed `960db105` at `20:21` (2026-12-12T01:21:32Z); runtime disabled-mode verification on that redeploy was not yet completed.

## Consolidated Hosted Acceptance Checklist for This Exact Successor SHA (F1 — Pending)

*(All checks run on a non-production Deploy Preview only; Production remains `AUTO_REPLY_ENABLED="false"` throughout.)*

1. **Disabled-by-default check (`AUTO_REPLY_ENABLED="false"`):** Submit EN (`contact`) and FR (`contact-fr`); confirm Netlify Forms records both, internal notifications arrive, zero acknowledgment emails send, and logs show `{"outcome":"disabled","deployContext":"deploy-preview","deployContextSource":...}` (verifies F1 & F9 runtime context).
2. **Production-context guard check (F9):** Temporarily set `AUTO_REPLY_MODE="production"` in preview with `AUTO_REPLY_ENABLED="true"`; submit once and confirm `{"outcome":"config-error","reason":"production-mode-requires-production-context","deployContext":"deploy-preview"}` and zero email sent; revert `AUTO_REPLY_MODE="controlled-test"`.
3. **Honeypot parity check (F7):** Confirm `netlify-honeypot="bot-field"` and hidden `bot-field` work on EN and FR (non-empty `bot-field` triggers zero acknowledgment).
4. **Controlled-test allowlist, self-address, EN/FR send, cooldown & duplicate checks:** Verify unauthorized recipient (`controlled-test-recipient-not-allowed`), self-address (`blocked-self-address`), EN send (`contact`, `formIdTrust` logged), FR send (`contact-fr` to distinct allowlisted address), duplicate suppression (`duplicate`), and cross-form cooldown (`rate-limited`).
5. **Preview-only quiesced retention verification (F4):** Set `AUTO_REPLY_ENABLED="false"`, run dry-run and bounded quiesced cleanup on expired preview keys, verify active keys skipped.
6. **Teardown & owner sign-off:** Keep `AUTO_REPLY_ENABLED="false"` in Preview and Production until owner approves retention schedule, merge, and separate production activation.
