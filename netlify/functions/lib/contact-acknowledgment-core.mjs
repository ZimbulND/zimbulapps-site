import { createHash } from "node:crypto";

export const ALLOWED_FORMS = Object.freeze({
  contact: "en",
  "contact-fr": "fr",
});

export const DEFAULTS = Object.freeze({
  dedupeWindowMs: 24 * 60 * 60 * 1000, // 24 hours
  recipientCooldownMs: 24 * 60 * 60 * 1000, // 24 hours
  recipientWindowMs: 7 * 24 * 60 * 60 * 1000, // 7 days
  recipientWindowLimit: 2,
  globalHourlyLimit: 30,
  casMaxAttempts: 5,
  smtpConnectionTimeoutMs: 10_000,
  smtpGreetingTimeoutMs: 10_000,
  smtpSocketTimeoutMs: 15_000,
});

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

  const requireTlsRaw = env?.SMTP_REQUIRE_TLS;
  let requireTls = true;
  if (requireTlsRaw === "false") {
    requireTls = false;
  } else if (requireTlsRaw !== undefined && requireTlsRaw !== "" && requireTlsRaw !== "true") {
    return { ok: false, reason: "smtp-tls-invalid" };
  }

  const user = typeof env?.SMTP_USER === "string" ? env.SMTP_USER.trim() : "";
  const pass = typeof env?.SMTP_PASS === "string" ? env.SMTP_PASS : "";
  if (!user || !pass) {
    return { ok: false, reason: "smtp-credentials-missing" };
  }

  const fromMailbox = extractMailboxAddress(env?.SMTP_FROM);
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
      requireTls,
      user,
      pass,
      from: fromMailbox.raw,
      fromEmail: fromMailbox.email,
      replyTo: replyToMailbox?.raw ?? null,
      replyToEmail: replyToMailbox?.email ?? null,
      connectionTimeoutMs,
      greetingTimeoutMs,
      socketTimeoutMs,
    },
  };
}

export function resolvePolicyConfig(env = process.env) {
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

  if (
    dedupeWindowMs === null ||
    recipientCooldownMs === null ||
    recipientWindowMs === null ||
    recipientWindowLimit === null ||
    globalHourlyLimit === null
  ) {
    return { ok: false, reason: "policy-config-invalid" };
  }

  const blockedDomains = typeof env?.AUTO_REPLY_BLOCKED_DOMAINS === "string"
    ? env.AUTO_REPLY_BLOCKED_DOMAINS.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
    : [];

  return {
    ok: true,
    policy: {
      dedupeWindowMs,
      recipientCooldownMs,
      recipientWindowMs,
      recipientWindowLimit,
      globalHourlyLimit,
      blockedDomains,
    },
  };
}

export function extractSubmission(event) {
  if (!event || typeof event !== "object" || !event.data || typeof event.data !== "object") {
    return { ok: false, reason: "malformed-event" };
  }
  const data = event.data;
  const rawFormName = typeof data["form-name"] === "string"
    ? data["form-name"].trim()
    : typeof event.formName === "string"
      ? event.formName.trim()
      : "";

  const language = ALLOWED_FORMS[rawFormName];
  if (!language) {
    return { ok: false, reason: "unsupported-form", form: rawFormName ? "unknown" : "missing" };
  }

  const honeypot = typeof data["bot-field"] === "string" ? data["bot-field"].trim() : "";
  if (honeypot.length > 0) {
    return { ok: false, reason: "bot-honeypot", form: rawFormName, language };
  }

  const rawEmail = typeof data.email === "string" ? data.email : "";
  const rawMessage = typeof data.message === "string" ? data.message.trim() : "";
  const rawName = typeof data.name === "string" ? data.name.trim() : "";
  const rawCompany = typeof data.company === "string" ? data.company.trim() : "";

  if (!rawEmail.trim()) {
    return { ok: false, reason: "missing-email", form: rawFormName, language };
  }
  if (!rawMessage) {
    return { ok: false, reason: "missing-message", form: rawFormName, language };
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

async function claimSubmissionKey(store, key, nowMs, dedupeWindowMs, maxAttempts) {
  const initialRecord = { status: "claimed", claimedAt: nowMs, updatedAt: nowMs };
  const first = await store.setJSON(key, initialRecord, { onlyIfNew: true });
  if (first?.modified) {
    return { ok: true, claimed: true, etag: first.etag };
  }

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const existing = await store.getWithMetadata(key);
    if (!existing || !existing.data) {
      const retry = await store.setJSON(key, initialRecord, { onlyIfNew: true });
      if (retry?.modified) return { ok: true, claimed: true, etag: retry.etag };
      continue;
    }
    const recordedAt = Number(existing.data.claimedAt || existing.data.updatedAt || 0);
    if (nowMs - recordedAt < dedupeWindowMs) {
      return { ok: true, claimed: false, reason: "duplicate-submission" };
    }
    const replaced = await store.setJSON(key, initialRecord, { onlyIfMatch: existing.etag });
    if (replaced?.modified) {
      return { ok: true, claimed: true, etag: replaced.etag };
    }
  }

  return { ok: false, reason: "store-contention" };
}

async function reserveRecipientSlot(store, recipientHash, nowMs, policy, maxAttempts) {
  const key = `rcpt/${recipientHash}`;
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

    const nextRecord = {
      timestamps: [...prevTimestamps, nowMs],
      updatedAt: nowMs,
    };

    const write = existing
      ? await store.setJSON(key, nextRecord, { onlyIfMatch: existing.etag })
      : await store.setJSON(key, nextRecord, { onlyIfNew: true });

    if (write?.modified) {
      return { ok: true, allowed: true };
    }
  }
  return { ok: false, reason: "store-contention" };
}

async function reserveGlobalHourlySlot(store, nowMs, globalHourlyLimit, maxAttempts) {
  const key = `global/${utcHourBucket(nowMs)}`;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const existing = await store.getWithMetadata(key);
    const count = Number.isInteger(existing?.data?.count) && existing.data.count >= 0
      ? existing.data.count
      : 0;
    if (count >= globalHourlyLimit) {
      return { ok: true, allowed: false, reason: "global-hourly-limit" };
    }
    const nextRecord = { count: count + 1, updatedAt: nowMs };
    const write = existing
      ? await store.setJSON(key, nextRecord, { onlyIfMatch: existing.etag })
      : await store.setJSON(key, nextRecord, { onlyIfNew: true });
    if (write?.modified) {
      return { ok: true, allowed: true };
    }
  }
  return { ok: false, reason: "store-contention" };
}

async function finalizeClaimKeys(store, claimedKeys, status, nowMs, errorCode = null) {
  for (const key of claimedKeys) {
    try {
      await store.setJSON(key, {
        status,
        claimedAt: nowMs,
        updatedAt: nowMs,
        ...(errorCode ? { errorCode } : {}),
      });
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
    return { outcome: "disabled" };
  }

  const extracted = extractSubmission(event);
  if (!extracted.ok) {
    emit({
      outcome: "ignored",
      reason: extracted.reason,
      ...(extracted.form ? { form: extracted.form } : {}),
      ...(extracted.language ? { language: extracted.language } : {}),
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

  const smtpResult = resolveSmtpConfig(env);
  if (!smtpResult.ok) {
    emit({
      outcome: "config-error",
      reason: smtpResult.reason,
      form: submission.formName,
      language: submission.language,
    });
    return { outcome: "config-error", reason: smtpResult.reason };
  }

  const recipientResult = validateRecipientEmail(submission.rawEmail, {
    senderEmails: [smtpResult.config.fromEmail, smtpResult.config.replyToEmail],
    blockedDomains: policyResult.policy.blockedDomains,
  });
  if (!recipientResult.ok) {
    emit({
      outcome: "blocked",
      reason: recipientResult.reason,
      form: submission.formName,
      language: submission.language,
    });
    return { outcome: "blocked", reason: recipientResult.reason };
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
    form: submission.formName,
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
        policyResult.policy.dedupeWindowMs,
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
      policyResult.policy.dedupeWindowMs,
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
      policyResult.policy,
      DEFAULTS.casMaxAttempts,
    );
    if (!rcptSlot.ok) {
      emit({ outcome: "store-error", reason: rcptSlot.reason, ...logMeta });
      return { outcome: "store-error", reason: rcptSlot.reason };
    }
    if (!rcptSlot.allowed) {
      await finalizeClaimKeys(store, claimedKeys, "rate-limited", nowMs, rcptSlot.reason);
      emit({ outcome: "rate-limited", reason: rcptSlot.reason, ...logMeta });
      return { outcome: "rate-limited", reason: rcptSlot.reason };
    }

    const globalSlot = await reserveGlobalHourlySlot(
      store,
      nowMs,
      policyResult.policy.globalHourlyLimit,
      DEFAULTS.casMaxAttempts,
    );
    if (!globalSlot.ok) {
      emit({ outcome: "store-error", reason: globalSlot.reason, ...logMeta });
      return { outcome: "store-error", reason: globalSlot.reason };
    }
    if (!globalSlot.allowed) {
      await finalizeClaimKeys(store, claimedKeys, "rate-limited", nowMs, globalSlot.reason);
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

  try {
    if (typeof createTransportFn !== "function") {
      throw Object.assign(new Error("transport-missing"), { code: "ETRANSPORT" });
    }
    const transport = createTransportFn(smtpResult.config);
    await transport.sendMail(message);
  } catch (err) {
    const errorCode = classifySmtpError(err);
    await finalizeClaimKeys(store, claimedKeys, "failed", nowMs, errorCode);
    emit({ outcome: "delivery-failed", reason: errorCode, ...logMeta });
    return { outcome: "delivery-failed", reason: errorCode };
  }

  await finalizeClaimKeys(store, claimedKeys, "sent", nowMs);
  emit({ outcome: "sent", ...logMeta });
  return { outcome: "sent", language: submission.language };
}
