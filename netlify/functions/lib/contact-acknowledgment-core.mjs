import { createHash } from "node:crypto";

export const ALLOWED_FORMS = Object.freeze({
  contact: "en",
  "contact-fr": "fr",
});

export const ALLOWED_MODES = Object.freeze(["production", "controlled-test"]);

export const DEFAULTS = Object.freeze({
  dedupeWindowMs: 24 * 60 * 60 * 1000, // 24 hours
  recipientCooldownMs: 24 * 60 * 60 * 1000, // 24 hours
  recipientWindowMs: 7 * 24 * 60 * 60 * 1000, // 7 days
  recipientWindowLimit: 2,
  globalHourlyLimit: 30,
  retentionGraceMs: 60 * 60 * 1000, // 1 hour post-window safety grace before cleanup
  cleanupMaxScan: 20,
  cleanupMaxDeletes: 10,
  maxTestRecipients: 10,
  casMaxAttempts: 5,
  smtpConnectionTimeoutMs: 10_000,
  smtpGreetingTimeoutMs: 10_000,
  smtpSocketTimeoutMs: 15_000,
});

const CLEANUP_PREFIXES = Object.freeze(["sub-id/", "sub-fp/", "rcpt/", "global/"]);

const BLOCKED_LOCAL_PARTS = new Set([
  "noreply",
  "no-reply",
  "no_reply",
  "no.reply",
  "donotreply",
  "do-not-reply",
  "do_not_reply",
  "do.not.reply",
  "mailer-daemon",
  "mailer_daemon",
  "postmaster",
  "bounce",
  "bounces",
  "auto-reply",
  "autoreply",
  "auto_reply",
  "autoresponder",
  "daemon",
  "root",
  "abuse",
  "null",
  "devnull",
]);

const RESERVED_DOMAINS = new Set([
  "localhost",
  "invalid",
  "local",
  "internal",
  "arpa",
]);

const CONTROL_OR_HEADER_INJECTION_RE = /[\r\n\0\u0001-\u001f\u007f]/;
const DISALLOWED_EMAIL_CHARS_RE = /[\s,;<>()[\]\\"]/;
const LOCAL_PART_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/i;
const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const TLD_RE = /^[a-z]{2,63}$/i;
const GLOBAL_HOUR_KEY_RE = /^global\/(\d{4}-\d{2}-\d{2}T\d{2})$/;

export const TEMPLATES = Object.freeze({
  en: Object.freeze({
    subject: "We received your inquiry — Zimbul Apps",
    text: [
      "Hello,",
      "",
      "Thank you for contacting Zimbul Apps LLC. This automated message confirms that we received your inquiry.",
      "",
      "We review messages during business hours and will follow up directly if a response is needed.",
      "Please do not reply to this automated acknowledgment or send confidential records by email.",
      "",
      "Privacy Policy: https://zimbulapps.com/privacy/",
      "",
      "Zimbul Apps LLC",
      "https://zimbulapps.com",
    ].join("\n"),
    html: [
      "<!doctype html>",
      '<html lang="en"><body>',
      "<p>Hello,</p>",
      "<p>Thank you for contacting Zimbul Apps LLC. This automated message confirms that we received your inquiry.</p>",
      "<p>We review messages during business hours and will follow up directly if a response is needed. Please do not reply to this automated acknowledgment or send confidential records by email.</p>",
      '<p><a href="https://zimbulapps.com/privacy/">Privacy Policy</a></p>',
      "<p>Zimbul Apps LLC<br>https://zimbulapps.com</p>",
      "</body></html>",
    ].join(""),
  }),
  fr: Object.freeze({
    subject: "Nous avons bien reçu votre demande — Zimbul Apps",
    text: [
      "Bonjour,",
      "",
      "Merci d’avoir contacté Zimbul Apps LLC. Ce message automatique confirme la réception de votre demande.",
      "",
      "Nous examinons les messages pendant les heures ouvrables et reviendrons vers vous directement si un suivi est nécessaire.",
      "Merci de ne pas répondre à cet accusé de réception automatique et de ne pas transmettre de données confidentielles par courriel.",
      "",
      "Politique de confidentialité : https://zimbulapps.com/fr/privacy/",
      "",
      "Zimbul Apps LLC",
      "https://zimbulapps.com/fr/",
    ].join("\n"),
    html: [
      "<!doctype html>",
      '<html lang="fr"><body>',
      "<p>Bonjour,</p>",
      "<p>Merci d’avoir contacté Zimbul Apps LLC. Ce message automatique confirme la réception de votre demande.</p>",
      "<p>Nous examinons les messages pendant les heures ouvrables et reviendrons vers vous directement si un suivi est nécessaire. Merci de ne pas répondre à cet accusé de réception automatique et de ne pas transmettre de données confidentielles par courriel.</p>",
      '<p><a href="https://zimbulapps.com/fr/privacy/">Politique de confidentialité</a></p>',
      "<p>Zimbul Apps LLC<br>https://zimbulapps.com/fr/</p>",
      "</body></html>",
    ].join(""),
  }),
});

export function sha256Hex(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

export function isAutoReplyEnabled(env = process.env) {
  return env?.AUTO_REPLY_ENABLED === "true";
}

function parsePositiveInt(raw, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(num) || num < min || num > max) return null;
  return num;
}

function parseEmailAddressSyntax(raw) {
  if (typeof raw !== "string") return { ok: false, reason: "invalid-email" };
  if (CONTROL_OR_HEADER_INJECTION_RE.test(raw)) {
    return { ok: false, reason: "invalid-email-control-chars" };
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized || normalized.length > 254) {
    return { ok: false, reason: "invalid-email" };
  }
  if (DISALLOWED_EMAIL_CHARS_RE.test(normalized)) {
    return { ok: false, reason: "invalid-email" };
  }
  const atIndex = normalized.indexOf("@");
  if (atIndex <= 0 || atIndex !== normalized.lastIndexOf("@")) {
    return { ok: false, reason: "invalid-email" };
  }
  const local = normalized.slice(0, atIndex);
  const domain = normalized.slice(atIndex + 1);
  if (
    local.length > 64 ||
    domain.length < 3 ||
    domain.length > 253 ||
    local.startsWith(".") ||
    local.endsWith(".") ||
    local.includes("..") ||
    !LOCAL_PART_RE.test(local)
  ) {
    return { ok: false, reason: "invalid-email" };
  }
  const labels = domain.split(".");
  if (labels.length < 2) {
    return { ok: false, reason: "invalid-email" };
  }
  for (const label of labels) {
    if (!DOMAIN_LABEL_RE.test(label)) {
      return { ok: false, reason: "invalid-email" };
    }
  }
  const tld = labels[labels.length - 1];
  if (!TLD_RE.test(tld)) {
    return { ok: false, reason: "invalid-email" };
  }
  return { ok: true, email: normalized, local, domain, tld };
}

function extractMailboxAddress(mailbox) {
  if (typeof mailbox !== "string") return null;
  if (CONTROL_OR_HEADER_INJECTION_RE.test(mailbox)) return null;
  const trimmed = mailbox.trim();
  if (!trimmed || trimmed.length > 320) return null;
  const angleMatch = trimmed.match(/<([^<>]+)>$/);
  const candidate = angleMatch ? angleMatch[1] : trimmed;
  if (angleMatch) {
    const displayPart = trimmed.slice(0, angleMatch.index).trim();
    if (displayPart.includes("<") || displayPart.includes(">")) return null;
  }
  const parsed = parseEmailAddressSyntax(candidate);
  return parsed.ok ? { raw: trimmed, email: parsed.email, domain: parsed.domain } : null;
}

export function validateRecipientEmail(rawEmail, { senderEmails = [], blockedDomains = [] } = {}) {
  const parsed = parseEmailAddressSyntax(rawEmail);
  if (!parsed.ok) return parsed;

  if (RESERVED_DOMAINS.has(parsed.domain) || RESERVED_DOMAINS.has(parsed.tld)) {
    return { ok: false, reason: "blocked-reserved-domain" };
  }

  const baseLocal = parsed.local.split("+")[0];
  if (BLOCKED_LOCAL_PARTS.has(parsed.local) || BLOCKED_LOCAL_PARTS.has(baseLocal)) {
    return { ok: false, reason: "blocked-role-address" };
  }

  const senderSet = new Set(senderEmails.filter(Boolean).map((e) => String(e).trim().toLowerCase()));
  if (senderSet.has(parsed.email)) {
    return { ok: false, reason: "blocked-self-address" };
  }

  for (const blocked of blockedDomains) {
    const b = String(blocked || "").trim().toLowerCase().replace(/^\.+/, "");
    if (!b) continue;
    if (parsed.domain === b || parsed.domain.endsWith(`.${b}`)) {
      return { ok: false, reason: "blocked-domain" };
    }
  }

  return { ok: true, email: parsed.email, domain: parsed.domain };
}

export function resolveSmtpConfig(env = process.env) {
  const host = typeof env?.SMTP_HOST === "string" ? env.SMTP_HOST.trim() : "";
  if (!host || CONTROL_OR_HEADER_INJECTION_RE.test(host) || /\s/.test(host)) {
    return { ok: false, reason: "smtp-host-invalid" };
  }

  const secureRaw = env?.SMTP_SECURE;
  let secure;
  if (secureRaw === undefined || secureRaw === "") {
    secure = undefined;
  } else if (secureRaw === "true") {
    secure = true;
  } else if (secureRaw === "false") {
    secure = false;
  } else {
    return { ok: false, reason: "smtp-secure-invalid" };
  }

  const defaultPort = secure === true ? 465 : 587;
  const port = parsePositiveInt(env?.SMTP_PORT, defaultPort, { min: 1, max: 65535 });
  if (port === null) {
    return { ok: false, reason: "smtp-port-invalid" };
  }
  const effectiveSecure = secure ?? port === 465;

  // Encrypted SMTP transport is mandatory: reject any attempt to disable TLS.
  const requireTlsRaw = env?.SMTP_REQUIRE_TLS;
  if (requireTlsRaw === "false") {
    return { ok: false, reason: "smtp-tls-required" };
  }
  if (requireTlsRaw !== undefined && requireTlsRaw !== "" && requireTlsRaw !== "true") {
    return { ok: false, reason: "smtp-tls-invalid" };
  }
  if (env?.SMTP_IGNORE_TLS === "true") {
    return { ok: false, reason: "smtp-tls-required" };
  }

  const user = typeof env?.SMTP_USER === "string" ? env.SMTP_USER.trim() : "";
  const pass = typeof env?.SMTP_PASS === "string" ? env.SMTP_PASS : "";
  if (!user || !pass) {
    return { ok: false, reason: "smtp-credentials-missing" };
  }

  // Default sender to validated existing SMTP account when SMTP_FROM is omitted.
  const rawFrom = typeof env?.SMTP_FROM === "string" ? env.SMTP_FROM.trim() : "";
  let fromMailbox;
  let senderSource;
  if (rawFrom) {
    fromMailbox = extractMailboxAddress(rawFrom);
    senderSource = "explicit";
  } else {
    const parsedUser = parseEmailAddressSyntax(user);
    if (parsedUser.ok) {
      fromMailbox = {
        raw: `Zimbul Apps <${parsedUser.email}>`,
        email: parsedUser.email,
        domain: parsedUser.domain,
      };
      senderSource = "smtp-user-default";
    } else {
      fromMailbox = null;
    }
  }
  if (!fromMailbox) {
    return { ok: false, reason: "smtp-from-invalid" };
  }

  let replyToMailbox = null;
  if (env?.SMTP_REPLY_TO !== undefined && env.SMTP_REPLY_TO !== "") {
    replyToMailbox = extractMailboxAddress(env.SMTP_REPLY_TO);
    if (!replyToMailbox) {
      return { ok: false, reason: "smtp-reply-to-invalid" };
    }
  }

  const connectionTimeoutMs = parsePositiveInt(
    env?.SMTP_CONNECTION_TIMEOUT_MS,
    DEFAULTS.smtpConnectionTimeoutMs,
    { min: 1000, max: 60_000 },
  );
  const greetingTimeoutMs = parsePositiveInt(
    env?.SMTP_GREETING_TIMEOUT_MS,
    DEFAULTS.smtpGreetingTimeoutMs,
    { min: 1000, max: 60_000 },
  );
  const socketTimeoutMs = parsePositiveInt(
    env?.SMTP_SOCKET_TIMEOUT_MS,
    DEFAULTS.smtpSocketTimeoutMs,
    { min: 1000, max: 60_000 },
  );
  if (connectionTimeoutMs === null || greetingTimeoutMs === null || socketTimeoutMs === null) {
    return { ok: false, reason: "smtp-timeout-invalid" };
  }

  return {
    ok: true,
    config: {
      host,
      port,
      secure: effectiveSecure,
      requireTls: true,
      user,
      pass,
      from: fromMailbox.raw,
      fromEmail: fromMailbox.email,
      senderSource,
      replyTo: replyToMailbox?.raw ?? null,
      replyToEmail: replyToMailbox?.email ?? null,
      connectionTimeoutMs,
      greetingTimeoutMs,
      socketTimeoutMs,
    },
  };
}

export function resolvePolicyConfig(env = process.env) {
  const rawMode = env?.AUTO_REPLY_MODE;
  // Default to fail-closed controlled-test mode so previews cannot accidentally send broadly.
  const mode = rawMode === undefined || rawMode === "" ? "controlled-test" : String(rawMode).trim();
  if (!ALLOWED_MODES.includes(mode)) {
    return { ok: false, reason: "policy-mode-invalid" };
  }

  // Prevent Deploy Previews, branch deploys, local dev, or unset contexts from entering production mode.
  const deployContext = typeof env?.CONTEXT === "string" ? env.CONTEXT.trim() : "";
  if (mode === "production" && deployContext !== "production") {
    return { ok: false, reason: "production-mode-requires-production-context" };
  }

  const dedupeWindowMs = parsePositiveInt(
    env?.AUTO_REPLY_DEDUPE_WINDOW_MS,
    DEFAULTS.dedupeWindowMs,
    { min: 60_000, max: 30 * 24 * 60 * 60 * 1000 },
  );
  const recipientCooldownMs = parsePositiveInt(
    env?.AUTO_REPLY_RECIPIENT_COOLDOWN_MS,
    DEFAULTS.recipientCooldownMs,
    { min: 60_000, max: 30 * 24 * 60 * 60 * 1000 },
  );
  const recipientWindowMs = parsePositiveInt(
    env?.AUTO_REPLY_RECIPIENT_WINDOW_MS,
    DEFAULTS.recipientWindowMs,
    { min: 60_000, max: 90 * 24 * 60 * 60 * 1000 },
  );
  const recipientWindowLimit = parsePositiveInt(
    env?.AUTO_REPLY_RECIPIENT_WEEKLY_LIMIT,
    DEFAULTS.recipientWindowLimit,
    { min: 1, max: 20 },
  );
  const globalHourlyLimit = parsePositiveInt(
    env?.AUTO_REPLY_GLOBAL_HOURLY_LIMIT,
    DEFAULTS.globalHourlyLimit,
    { min: 1, max: 500 },
  );
  const retentionGraceMs = parsePositiveInt(
    env?.AUTO_REPLY_RETENTION_GRACE_MS,
    DEFAULTS.retentionGraceMs,
    { min: 60_000, max: 7 * 24 * 60 * 60 * 1000 },
  );
  const cleanupMaxScan = parsePositiveInt(
    env?.AUTO_REPLY_CLEANUP_MAX_SCAN,
    DEFAULTS.cleanupMaxScan,
    { min: 1, max: 200 },
  );
  const cleanupMaxDeletes = parsePositiveInt(
    env?.AUTO_REPLY_CLEANUP_MAX_DELETES,
    DEFAULTS.cleanupMaxDeletes,
    { min: 1, max: 100 },
  );

  if (
    dedupeWindowMs === null ||
    recipientCooldownMs === null ||
    recipientWindowMs === null ||
    recipientWindowLimit === null ||
    globalHourlyLimit === null ||
    retentionGraceMs === null ||
    cleanupMaxScan === null ||
    cleanupMaxDeletes === null
  ) {
    return { ok: false, reason: "policy-config-invalid" };
  }

  // Inline automatic deletion is hard-disabled because @netlify/blobs delete(key) lacks atomic ETag conditions.
  const cleanupOnEventRaw = env?.AUTO_REPLY_CLEANUP_ON_EVENT;
  if (cleanupOnEventRaw !== undefined && cleanupOnEventRaw !== "" && cleanupOnEventRaw !== "false") {
    return { ok: false, reason: "inline-cleanup-disabled" };
  }

  const blockedDomains = typeof env?.AUTO_REPLY_BLOCKED_DOMAINS === "string"
    ? env.AUTO_REPLY_BLOCKED_DOMAINS.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
    : [];

  // Fail-closed controlled-test allowlist: every entry must be a valid non-reserved email.
  let testRecipients = null;
  if (mode === "controlled-test") {
    const rawList = typeof env?.AUTO_REPLY_TEST_RECIPIENTS === "string"
      ? env.AUTO_REPLY_TEST_RECIPIENTS
      : "";
    if (!rawList.trim() || CONTROL_OR_HEADER_INJECTION_RE.test(rawList)) {
      return { ok: false, reason: "test-recipients-invalid" };
    }
    const parts = rawList.split(",").map((s) => s.trim());
    if (parts.length === 0 || parts.length > DEFAULTS.maxTestRecipients) {
      return { ok: false, reason: "test-recipients-invalid" };
    }
    const normalizedSet = new Set();
    for (const part of parts) {
      if (!part || part.includes("*")) {
        return { ok: false, reason: "test-recipients-invalid" };
      }
      const checked = validateRecipientEmail(part, { blockedDomains });
      if (!checked.ok) {
        return { ok: false, reason: "test-recipients-invalid" };
      }
      normalizedSet.add(checked.email);
    }
    if (normalizedSet.size === 0) {
      return { ok: false, reason: "test-recipients-invalid" };
    }
    testRecipients = normalizedSet;
  }

  return {
    ok: true,
    policy: {
      mode,
      testRecipients,
      dedupeWindowMs,
      recipientCooldownMs,
      recipientWindowMs,
      recipientWindowLimit,
      globalHourlyLimit,
      retentionGraceMs,
      cleanupOnEvent: false,
      cleanupMaxScan,
      cleanupMaxDeletes,
      blockedDomains,
    },
  };
}

const SAFE_DIAGNOSTIC_KEY_RE = /^[a-zA-Z0-9_-]{1,32}$/;

function summarizeDataKeys(data) {
  if (!data || typeof data !== "object") return [];
  return Object.keys(data)
    .filter((key) => SAFE_DIAGNOSTIC_KEY_RE.test(key))
    .sort()
    .slice(0, 16);
}

export function extractSubmission(event) {
  if (!event || typeof event !== "object" || !event.data || typeof event.data !== "object") {
    return { ok: false, reason: "malformed-event" };
  }
  const data = event.data;
  const dataKeys = summarizeDataKeys(data);

  // Netlify Forms v2 FormSubmittedEvent delivers only { data: Record<string, string> }
  // and strips the reserved "form-name" intake field. Support our explicit non-reserved
  // "contact-form-id" field first, while still accepting explicit form-name/formName
  // metadata and failing closed on missing, unknown, or conflicting identifiers.
  const candidates = [
    ["contact-form-id", data["contact-form-id"]],
    ["form-name", data["form-name"]],
    ["form_name", data.form_name],
    ["event.formName", event.formName],
    ["event.form_name", event.form_name],
  ]
    .filter(([, val]) => typeof val === "string" && val.trim().length > 0)
    .map(([source, val]) => [source, val.trim()]);

  const distinctValues = new Set(candidates.map(([, val]) => val));
  if (distinctValues.size > 1) {
    return {
      ok: false,
      reason: "conflicting-form-id",
      form: "conflict",
      formIdSource: "conflict",
      dataKeys,
    };
  }

  const formIdSource = candidates.length > 0 ? candidates[0][0] : "none";
  const rawFormName = candidates.length > 0 ? candidates[0][1] : "";

  const language = ALLOWED_FORMS[rawFormName];
  if (!language) {
    return {
      ok: false,
      reason: "unsupported-form",
      form: rawFormName ? "unknown" : "missing",
      formIdSource,
      dataKeys,
    };
  }

  const honeypot = typeof data["bot-field"] === "string" ? data["bot-field"].trim() : "";
  if (honeypot.length > 0) {
    return { ok: false, reason: "bot-honeypot", form: rawFormName, language, formIdSource };
  }

  const rawEmail = typeof data.email === "string" ? data.email : "";
  const rawMessage = typeof data.message === "string" ? data.message.trim() : "";
  const rawName = typeof data.name === "string" ? data.name.trim() : "";
  const rawCompany = typeof data.company === "string" ? data.company.trim() : "";

  if (!rawEmail.trim()) {
    return { ok: false, reason: "missing-email", form: rawFormName, language, formIdSource };
  }
  if (!rawMessage) {
    return { ok: false, reason: "missing-message", form: rawFormName, language, formIdSource };
  }

  const explicitSubmissionId =
    typeof event.id === "string" && event.id.trim()
      ? event.id.trim()
      : typeof event.submissionId === "string" && event.submissionId.trim()
        ? event.submissionId.trim()
        : null;

  return {
    ok: true,
    submission: {
      formName: rawFormName,
      formIdSource,
      language,
      rawEmail,
      messageNormalized: rawMessage.replace(/\s+/g, " "),
      nameNormalized: rawName.replace(/\s+/g, " "),
      companyNormalized: rawCompany.replace(/\s+/g, " "),
      explicitSubmissionId,
    },
  };
}

export function buildAcknowledgmentMessage({ language, to, from, replyTo }) {
  const template = TEMPLATES[language];
  if (!template) {
    throw new Error(`Unsupported language: ${language}`);
  }
  const message = {
    from,
    to,
    subject: template.subject,
    text: template.text,
    html: template.html,
    headers: {
      "Auto-Submitted": "auto-replied",
      "X-Auto-Response-Suppress": "All, AutoReply, OOF",
      Precedence: "bulk",
    },
  };
  if (replyTo) {
    message.replyTo = replyTo;
  }
  return message;
}

function classifySmtpError(err) {
  const code = typeof err?.code === "string" ? err.code.toUpperCase() : "";
  const responseCode = Number(err?.responseCode);
  if (code === "EAUTH" || responseCode === 535 || responseCode === 534) {
    return "smtp-auth-failed";
  }
  if (code === "ETLS") {
    return "smtp-tls-required";
  }
  if (
    code === "ETIMEDOUT" ||
    code === "ESOCKET" ||
    code === "ECONNECTION" ||
    code === "ECONNREFUSED" ||
    code === "ENOTFOUND" ||
    code === "EAI_AGAIN"
  ) {
    return "smtp-connection-failed";
  }
  if (code === "EENVELOPE" || (responseCode >= 500 && responseCode < 600)) {
    return "smtp-rejected";
  }
  if (responseCode >= 400 && responseCode < 500) {
    return "smtp-temporary-failure";
  }
  return "smtp-send-failed";
}

function utcHourBucket(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 13);
}

function utcHourEndMs(hourBucket) {
  const start = Date.parse(`${hourBucket}:00:00.000Z`);
  return Number.isFinite(start) ? start + 60 * 60 * 1000 : null;
}

export function isRecordSafeToDelete(key, data, nowMs, policy) {
  if (!key || typeof key !== "string" || !data || typeof data !== "object") {
    return false;
  }
  const grace = policy.retentionGraceMs;

  if (key.startsWith("sub-id/") || key.startsWith("sub-fp/")) {
    const claimedAt = Number(data.claimedAt);
    const updatedAt = Number(data.updatedAt ?? claimedAt);
    if (!Number.isFinite(claimedAt) || !Number.isFinite(updatedAt)) return false;
    const latest = Math.max(claimedAt, updatedAt);
    const minSafeDeleteAt = latest + policy.dedupeWindowMs + grace;
    const explicitExpires = Number(data.expiresAt);
    const effectiveDeleteAt = Number.isFinite(explicitExpires)
      ? Math.max(minSafeDeleteAt, explicitExpires)
      : minSafeDeleteAt;
    return nowMs >= effectiveDeleteAt;
  }

  if (key.startsWith("rcpt/")) {
    if (!Array.isArray(data.timestamps)) return false;
    const validTimestamps = data.timestamps.filter((t) => typeof t === "number" && Number.isFinite(t));
    if (validTimestamps.length !== data.timestamps.length) return false;
    const updatedAt = Number(data.updatedAt);
    if (!Number.isFinite(updatedAt)) return false;
    const activeHorizon = Math.max(policy.recipientCooldownMs, policy.recipientWindowMs);
    const latestActivity = validTimestamps.length > 0
      ? Math.max(updatedAt, ...validTimestamps)
      : updatedAt;
    const minSafeDeleteAt = latestActivity + activeHorizon + grace;
    const explicitExpires = Number(data.expiresAt);
    const effectiveDeleteAt = Number.isFinite(explicitExpires)
      ? Math.max(minSafeDeleteAt, explicitExpires)
      : minSafeDeleteAt;
    return nowMs >= effectiveDeleteAt;
  }

  const globalMatch = key.match(GLOBAL_HOUR_KEY_RE);
  if (globalMatch) {
    const bucketEnd = utcHourEndMs(globalMatch[1]);
    if (bucketEnd === null) return false;
    const minSafeDeleteAt = bucketEnd + grace;
    const explicitExpires = Number(data.expiresAt);
    const effectiveDeleteAt = Number.isFinite(explicitExpires)
      ? Math.max(minSafeDeleteAt, explicitExpires)
      : minSafeDeleteAt;
    return nowMs >= effectiveDeleteAt;
  }

  return false;
}

// Explicit operator maintenance utility only — NEVER invoked inline during formSubmitted.
// Because @netlify/blobs delete(key) lacks an atomic ETag condition, physical deletion requires
// explicit operator approval during a quiesced window (AUTO_REPLY_ENABLED=false).
export async function cleanupExpiredRecords(
  store,
  {
    nowMs,
    policy,
    operatorApprovedQuiesced = false,
    allowMutableKeyDeletion = false,
    maxScan = policy?.cleanupMaxScan ?? DEFAULTS.cleanupMaxScan,
    maxDeletes = policy?.cleanupMaxDeletes ?? DEFAULTS.cleanupMaxDeletes,
  } = {},
) {
  if (operatorApprovedQuiesced !== true) {
    return {
      ok: false,
      reason: "operator-quiescence-approval-required",
      scanned: 0,
      deleted: 0,
      skippedActive: 0,
      errors: 0,
    };
  }
  if (
    !store ||
    typeof store.list !== "function" ||
    typeof store.getWithMetadata !== "function" ||
    typeof store.delete !== "function"
  ) {
    return {
      ok: false,
      reason: "cleanup-unsupported",
      scanned: 0,
      deleted: 0,
      skippedActive: 0,
      errors: 0,
    };
  }

  const prefixes = allowMutableKeyDeletion === true ? CLEANUP_PREFIXES : ["global/"];
  let scanned = 0;
  let deleted = 0;
  let skippedActive = 0;
  let errors = 0;

  for (const prefix of prefixes) {
    if (scanned >= maxScan || deleted >= maxDeletes) break;
    let listed;
    try {
      listed = await store.list({ prefix });
    } catch {
      errors += 1;
      continue;
    }
    const blobs = Array.isArray(listed?.blobs) ? listed.blobs : [];
    for (const entry of blobs) {
      if (scanned >= maxScan || deleted >= maxDeletes) break;
      const key = entry?.key;
      if (typeof key !== "string" || !key.startsWith(prefix)) continue;
      scanned += 1;
      try {
        const record = await store.getWithMetadata(key);
        if (!record || !record.data) continue;
        if (isRecordSafeToDelete(key, record.data, nowMs, policy)) {
          await store.delete(key);
          deleted += 1;
        } else {
          skippedActive += 1;
        }
      } catch {
        errors += 1;
      }
    }
  }

  return { ok: errors === 0, scanned, deleted, skippedActive, errors };
}

async function claimSubmissionKey(store, key, nowMs, policy, maxAttempts) {
  const expiresAt = nowMs + policy.dedupeWindowMs + policy.retentionGraceMs;
  const initialRecord = { status: "claimed", claimedAt: nowMs, updatedAt: nowMs, expiresAt };
  const first = await store.setJSON(key, initialRecord, { onlyIfNew: true, metadata: { expiresAt } });
  if (first?.modified) {
    return { ok: true, claimed: true, etag: first.etag };
  }

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const existing = await store.getWithMetadata(key);
    if (!existing || !existing.data) {
      const retry = await store.setJSON(key, initialRecord, { onlyIfNew: true, metadata: { expiresAt } });
      if (retry?.modified) return { ok: true, claimed: true, etag: retry.etag };
      continue;
    }
    const recordedAt = Number(existing.data.claimedAt || existing.data.updatedAt || 0);
    if (nowMs - recordedAt < policy.dedupeWindowMs) {
      return { ok: true, claimed: false, reason: "duplicate-submission" };
    }
    const replaced = await store.setJSON(key, initialRecord, {
      onlyIfMatch: existing.etag,
      metadata: { expiresAt },
    });
    if (replaced?.modified) {
      return { ok: true, claimed: true, etag: replaced.etag };
    }
  }

  return { ok: false, reason: "store-contention" };
}

async function reserveRecipientSlot(store, recipientHash, nowMs, policy, maxAttempts) {
  const key = `rcpt/${recipientHash}`;
  const activeHorizon = Math.max(policy.recipientCooldownMs, policy.recipientWindowMs);
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const existing = await store.getWithMetadata(key);
    const prevTimestamps = Array.isArray(existing?.data?.timestamps)
      ? existing.data.timestamps.filter(
          (t) => typeof t === "number" && Number.isFinite(t) && nowMs - t < policy.recipientWindowMs,
        )
      : [];

    const mostRecent = prevTimestamps.length > 0 ? Math.max(...prevTimestamps) : null;
    if (mostRecent !== null && nowMs - mostRecent < policy.recipientCooldownMs) {
      return { ok: true, allowed: false, reason: "recipient-cooldown" };
    }
    if (prevTimestamps.length >= policy.recipientWindowLimit) {
      return { ok: true, allowed: false, reason: "recipient-window-limit" };
    }

    const expiresAt = nowMs + activeHorizon + policy.retentionGraceMs;
    const nextRecord = {
      timestamps: [...prevTimestamps, nowMs],
      updatedAt: nowMs,
      expiresAt,
    };

    const write = existing
      ? await store.setJSON(key, nextRecord, { onlyIfMatch: existing.etag, metadata: { expiresAt } })
      : await store.setJSON(key, nextRecord, { onlyIfNew: true, metadata: { expiresAt } });

    if (write?.modified) {
      return { ok: true, allowed: true };
    }
  }
  return { ok: false, reason: "store-contention" };
}

async function reserveGlobalHourlySlot(store, nowMs, policy, maxAttempts) {
  const bucket = utcHourBucket(nowMs);
  const key = `global/${bucket}`;
  const expiresAt = (utcHourEndMs(bucket) ?? nowMs + 60 * 60 * 1000) + policy.retentionGraceMs;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const existing = await store.getWithMetadata(key);
    const count = Number.isInteger(existing?.data?.count) && existing.data.count >= 0
      ? existing.data.count
      : 0;
    if (count >= policy.globalHourlyLimit) {
      return { ok: true, allowed: false, reason: "global-hourly-limit" };
    }
    const nextRecord = { count: count + 1, updatedAt: nowMs, expiresAt };
    const write = existing
      ? await store.setJSON(key, nextRecord, { onlyIfMatch: existing.etag, metadata: { expiresAt } })
      : await store.setJSON(key, nextRecord, { onlyIfNew: true, metadata: { expiresAt } });
    if (write?.modified) {
      return { ok: true, allowed: true };
    }
  }
  return { ok: false, reason: "store-contention" };
}

async function finalizeClaimKeys(store, claimedKeys, status, nowMs, policy, errorCode = null) {
  const expiresAt = nowMs + policy.dedupeWindowMs + policy.retentionGraceMs;
  for (const key of claimedKeys) {
    try {
      await store.setJSON(
        key,
        {
          status,
          claimedAt: nowMs,
          updatedAt: nowMs,
          expiresAt,
          ...(errorCode ? { errorCode } : {}),
        },
        { metadata: { expiresAt } },
      );
    } catch {
      // Best-effort status update; original claim already protects against duplicate sends.
    }
  }
}

export async function handleContactAcknowledgment(event, deps = {}) {
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? ((entry) => console.info(JSON.stringify(entry)));
  const getStoreFn = deps.getStore;
  const createTransportFn = deps.createTransport;

  const emit = (fields) => {
    const record = {
      component: "contact-acknowledgment",
      timestamp: new Date(now()).toISOString(),
      ...fields,
    };
    try {
      log(record);
    } catch {
      // Never let logging fail or block submission preservation.
    }
    return record;
  };

  if (!isAutoReplyEnabled(env)) {
    const deployContext = typeof env?.CONTEXT === "string" && env.CONTEXT.trim()
      ? env.CONTEXT.trim()
      : "unset";
    emit({ outcome: "disabled", deployContext });
    return { outcome: "disabled" };
  }

  const extracted = extractSubmission(event);
  if (!extracted.ok) {
    emit({
      outcome: "ignored",
      reason: extracted.reason,
      ...(extracted.form ? { form: extracted.form } : {}),
      ...(extracted.language ? { language: extracted.language } : {}),
      ...(extracted.formIdSource ? { formIdSource: extracted.formIdSource } : {}),
      ...(Array.isArray(extracted.dataKeys) ? { dataKeys: extracted.dataKeys } : {}),
    });
    return { outcome: "ignored", reason: extracted.reason };
  }

  const { submission } = extracted;

  const policyResult = resolvePolicyConfig(env);
  if (!policyResult.ok) {
    emit({
      outcome: "config-error",
      reason: policyResult.reason,
      form: submission.formName,
      language: submission.language,
    });
    return { outcome: "config-error", reason: policyResult.reason };
  }

  const { policy } = policyResult;

  const smtpResult = resolveSmtpConfig(env);
  if (!smtpResult.ok) {
    emit({
      outcome: "config-error",
      reason: smtpResult.reason,
      mode: policy.mode,
      form: submission.formName,
      language: submission.language,
    });
    return { outcome: "config-error", reason: smtpResult.reason };
  }

  const recipientResult = validateRecipientEmail(submission.rawEmail, {
    senderEmails: [smtpResult.config.fromEmail, smtpResult.config.replyToEmail],
    blockedDomains: policy.blockedDomains,
  });
  if (!recipientResult.ok) {
    emit({
      outcome: "blocked",
      reason: recipientResult.reason,
      mode: policy.mode,
      form: submission.formName,
      language: submission.language,
    });
    return { outcome: "blocked", reason: recipientResult.reason };
  }

  // Fail-closed controlled-test mode: allow only explicitly configured owner test recipients.
  if (policy.mode === "controlled-test") {
    if (!policy.testRecipients || !policy.testRecipients.has(recipientResult.email)) {
      emit({
        outcome: "blocked",
        reason: "controlled-test-recipient-not-allowed",
        mode: policy.mode,
        form: submission.formName,
        language: submission.language,
      });
      return { outcome: "blocked", reason: "controlled-test-recipient-not-allowed" };
    }
  }

  const nowMs = now();
  const recipientHash = sha256Hex(recipientResult.email);
  const fingerprintHash = sha256Hex(
    [
      submission.formName,
      recipientResult.email,
      submission.nameNormalized,
      submission.companyNormalized,
      submission.messageNormalized,
    ].join("\0"),
  );
  const explicitIdHash = submission.explicitSubmissionId
    ? sha256Hex(submission.explicitSubmissionId)
    : null;

  const logMeta = {
    mode: policy.mode,
    form: submission.formName,
    formIdSource: submission.formIdSource,
    language: submission.language,
    recipientHashPrefix: recipientHash.slice(0, 12),
    submissionHashPrefix: (explicitIdHash || fingerprintHash).slice(0, 12),
  };

  let store;
  try {
    store = typeof getStoreFn === "function" ? getStoreFn() : null;
    if (!store || typeof store.getWithMetadata !== "function" || typeof store.setJSON !== "function") {
      throw new Error("store-missing");
    }
  } catch {
    emit({ outcome: "store-error", reason: "durable-store-unavailable", ...logMeta });
    return { outcome: "store-error", reason: "durable-store-unavailable" };
  }

  const claimedKeys = [];
  try {
    if (explicitIdHash) {
      const idKey = `sub-id/${explicitIdHash}`;
      const idClaim = await claimSubmissionKey(
        store,
        idKey,
        nowMs,
        policy,
        DEFAULTS.casMaxAttempts,
      );
      if (!idClaim.ok) {
        emit({ outcome: "store-error", reason: idClaim.reason, ...logMeta });
        return { outcome: "store-error", reason: idClaim.reason };
      }
      if (!idClaim.claimed) {
        emit({ outcome: "duplicate", reason: idClaim.reason, ...logMeta });
        return { outcome: "duplicate", reason: idClaim.reason };
      }
      claimedKeys.push(idKey);
    }

    const fpKey = `sub-fp/${fingerprintHash}`;
    const fpClaim = await claimSubmissionKey(
      store,
      fpKey,
      nowMs,
      policy,
      DEFAULTS.casMaxAttempts,
    );
    if (!fpClaim.ok) {
      emit({ outcome: "store-error", reason: fpClaim.reason, ...logMeta });
      return { outcome: "store-error", reason: fpClaim.reason };
    }
    if (!fpClaim.claimed) {
      emit({ outcome: "duplicate", reason: fpClaim.reason, ...logMeta });
      return { outcome: "duplicate", reason: fpClaim.reason };
    }
    claimedKeys.push(fpKey);

    const rcptSlot = await reserveRecipientSlot(
      store,
      recipientHash,
      nowMs,
      policy,
      DEFAULTS.casMaxAttempts,
    );
    if (!rcptSlot.ok) {
      emit({ outcome: "store-error", reason: rcptSlot.reason, ...logMeta });
      return { outcome: "store-error", reason: rcptSlot.reason };
    }
    if (!rcptSlot.allowed) {
      await finalizeClaimKeys(store, claimedKeys, "rate-limited", nowMs, policy, rcptSlot.reason);
      emit({ outcome: "rate-limited", reason: rcptSlot.reason, ...logMeta });
      return { outcome: "rate-limited", reason: rcptSlot.reason };
    }

    const globalSlot = await reserveGlobalHourlySlot(
      store,
      nowMs,
      policy,
      DEFAULTS.casMaxAttempts,
    );
    if (!globalSlot.ok) {
      emit({ outcome: "store-error", reason: globalSlot.reason, ...logMeta });
      return { outcome: "store-error", reason: globalSlot.reason };
    }
    if (!globalSlot.allowed) {
      await finalizeClaimKeys(store, claimedKeys, "rate-limited", nowMs, policy, globalSlot.reason);
      emit({ outcome: "rate-limited", reason: globalSlot.reason, ...logMeta });
      return { outcome: "rate-limited", reason: globalSlot.reason };
    }
  } catch {
    emit({ outcome: "store-error", reason: "durable-store-unavailable", ...logMeta });
    return { outcome: "store-error", reason: "durable-store-unavailable" };
  }

  const message = buildAcknowledgmentMessage({
    language: submission.language,
    to: recipientResult.email,
    from: smtpResult.config.from,
    replyTo: smtpResult.config.replyTo,
  });

  let finalResult;
  try {
    if (typeof createTransportFn !== "function") {
      throw Object.assign(new Error("transport-missing"), { code: "ETRANSPORT" });
    }
    const transport = createTransportFn(smtpResult.config);
    await transport.sendMail(message);
    await finalizeClaimKeys(store, claimedKeys, "sent", nowMs, policy);
    emit({ outcome: "sent", ...logMeta });
    finalResult = { outcome: "sent", language: submission.language, mode: policy.mode };
  } catch (err) {
    const errorCode = classifySmtpError(err);
    await finalizeClaimKeys(store, claimedKeys, "failed", nowMs, policy, errorCode);
    emit({ outcome: "delivery-failed", reason: errorCode, ...logMeta });
    finalResult = { outcome: "delivery-failed", reason: errorCode, mode: policy.mode };
  }

  // Inline automatic deletion is intentionally absent: @netlify/blobs delete(key) is non-conditional.
  // Records expire logically; physical deletion requires the documented quiesced operator procedure.
  return finalResult;
}
