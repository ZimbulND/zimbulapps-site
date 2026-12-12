import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import entryFunction from "../netlify/functions/contact-acknowledgment.mjs";
import { createSmtpTransport } from "../netlify/functions/lib/smtp-transport.mjs";
import {
  TEMPLATES,
  buildAcknowledgmentMessage,
  cleanupExpiredRecords,
  extractSubmission,
  handleContactAcknowledgment,
  isAutoReplyEnabled,
  isRecordSafeToDelete,
  resolveDeployContext,
  resolvePolicyConfig,
  resolveSmtpConfig,
  validateRecipientEmail,
} from "../netlify/functions/lib/contact-acknowledgment-core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function createMockBlobStore({ failOn = null } = {}) {
  const map = new Map();
  let version = 0;
  let deleteCalls = 0;

  return {
    map,
    get deleteCalls() {
      return deleteCalls;
    },
    async getWithMetadata(key) {
      if (failOn === "get" || failOn === "all") {
        throw new Error("Simulated Netlify Blobs outage");
      }
      const entry = map.get(key);
      if (!entry) return null;
      return {
        data: structuredClone(entry.data),
        etag: entry.etag,
        metadata: structuredClone(entry.metadata || {}),
      };
    },
    async setJSON(key, value, options = {}) {
      if (failOn === "set" || failOn === "all") {
        throw new Error("Simulated Netlify Blobs write outage");
      }
      const existing = map.get(key);
      if (options.onlyIfNew && existing) {
        return { modified: false };
      }
      if (options.onlyIfMatch !== undefined && (!existing || existing.etag !== options.onlyIfMatch)) {
        return { modified: false };
      }
      version += 1;
      const etag = `etag-${version}`;
      map.set(key, {
        data: structuredClone(value),
        etag,
        metadata: structuredClone(options.metadata || {}),
      });
      return { modified: true, etag };
    },
    async list(options = {}) {
      if (failOn === "list" || failOn === "all") {
        throw new Error("Simulated Netlify Blobs list outage");
      }
      const prefix = options?.prefix || "";
      const blobs = [];
      for (const [key, entry] of map.entries()) {
        if (!prefix || key.startsWith(prefix)) {
          blobs.push({ key, etag: entry.etag });
        }
      }
      return { blobs, directories: [] };
    },
    async delete(key) {
      deleteCalls += 1;
      if (failOn === "delete" || failOn === "all") {
        throw new Error("Simulated Netlify Blobs delete outage");
      }
      map.delete(key);
    },
  };
}

function createMockTransport({ failWith = null, delayMs = 0 } = {}) {
  const sent = [];
  return {
    sent,
    factory(smtpConfig) {
      return {
        async sendMail(message) {
          if (delayMs > 0) {
            await new Promise((r) => setTimeout(r, delayMs));
          }
          if (failWith) {
            throw failWith;
          }
          sent.push({
            smtpConfig: {
              host: smtpConfig.host,
              port: smtpConfig.port,
              secure: smtpConfig.secure,
              requireTls: smtpConfig.requireTls,
              senderSource: smtpConfig.senderSource,
            },
            message,
          });
          return { messageId: `<mock-${sent.length}@zimbulapps.test>` };
        },
      };
    },
  };
}

function validProductionEnv(overrides = {}) {
  return {
    AUTO_REPLY_ENABLED: "true",
    AUTO_REPLY_MODE: "production",
    CONTEXT: "production",
    SMTP_HOST: "smtp.provider.test",
    SMTP_PORT: "587",
    SMTP_SECURE: "false",
    SMTP_USER: "contact@zimbulapps.com",
    SMTP_PASS: "super-secret-smtp-password-999",
    SMTP_FROM: "Zimbul Apps <noreply@zimbulapps.com>",
    SMTP_REPLY_TO: "contact@zimbulapps.com",
    ...overrides,
  };
}

function makeEvent(dataOverrides = {}, eventOverrides = {}) {
  return {
    data: {
      "form-name": "contact",
      name: "Jordan Rivera",
      email: "jordan.rivera@acme-builders.org",
      company: "Acme Builders LLC",
      message: "Confidential inquiry about operational sprint pricing.",
      ...dataOverrides,
    },
    ...eventOverrides,
  };
}

function assertNoSensitiveData(logs, store, sensitiveValues) {
  const serializedLogs = JSON.stringify(logs);
  for (const secret of sensitiveValues) {
    assert.equal(
      serializedLogs.includes(secret),
      false,
      `Sensitive value leaked into logs: ${secret}`,
    );
  }
  if (store) {
    const serializedStore = JSON.stringify([...store.map.entries()]);
    for (const secret of sensitiveValues) {
      assert.equal(
        serializedStore.includes(secret),
        false,
        `Sensitive value leaked into durable store: ${secret}`,
      );
    }
  }
}

test("function entry exports only Netlify formSubmitted event handler (no public HTTP handler)", () => {
  assert.equal(typeof entryFunction, "object");
  assert.equal(typeof entryFunction.formSubmitted, "function");
  assert.equal("fetch" in entryFunction, false);
  assert.equal("handler" in entryFunction, false);
  assert.deepEqual(Object.keys(entryFunction), ["formSubmitted"]);
});

test("automatic replies are strictly disabled by default", async () => {
  for (const val of [undefined, "", "false", "FALSE", "TRUE", "1", "yes", " true "]) {
    const store = createMockBlobStore({ failOn: "all" });
    const transport = createMockTransport();
    const logs = [];
    const result = await handleContactAcknowledgment(makeEvent(), {
      env: validProductionEnv({ AUTO_REPLY_ENABLED: val }),
      getStore: () => store,
      createTransport: transport.factory,
      log: (r) => logs.push(r),
    });
    assert.equal(result.outcome, "disabled");
    assert.equal(transport.sent.length, 0);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].outcome, "disabled");
    assert.equal(logs[0].deployContext, "production");
  }
  assert.equal(isAutoReplyEnabled({}), false);
  assert.equal(isAutoReplyEnabled({ AUTO_REPLY_ENABLED: "true" }), true);
});

test("controlled-test is the default mode and preview contexts cannot accidentally enter unrestricted production mode", async () => {
  // Omitting AUTO_REPLY_MODE defaults to controlled-test and fails closed without allowlist
  assert.deepEqual(resolvePolicyConfig({}), { ok: false, reason: "test-recipients-invalid" });

  // Preview, branch-deploy, dev, or unset CONTEXT cannot enter unrestricted production mode
  for (const ctx of [undefined, "", "deploy-preview", "branch-deploy", "dev", "staging"]) {
    const policyRes = resolvePolicyConfig({ AUTO_REPLY_MODE: "production", CONTEXT: ctx });
    assert.deepEqual(policyRes, { ok: false, reason: "production-mode-requires-production-context" });

    const store = createMockBlobStore();
    const transport = createMockTransport();
    const res = await handleContactAcknowledgment(makeEvent(), {
      env: validProductionEnv({ CONTEXT: ctx }),
      getStore: () => store,
      createTransport: transport.factory,
      log: () => {},
    });
    assert.deepEqual(res, {
      outcome: "config-error",
      reason: "production-mode-requires-production-context",
    });
    assert.equal(transport.sent.length, 0);
    assert.equal(store.map.size, 0);
  }

  // In a deploy-preview with default mode (omitted AUTO_REPLY_MODE) and explicit owner allowlist,
  // unlisted recipients are blocked and listed owner test recipients succeed via mock transport.
  const previewEnv = validProductionEnv({
    AUTO_REPLY_MODE: "",
    CONTEXT: "deploy-preview",
    AUTO_REPLY_TEST_RECIPIENTS: "owner+en@zimbul-test.org, owner+fr@zimbul-test.org",
  });
  const store = createMockBlobStore();
  const transport = createMockTransport();
  const now = () => Date.UTC(2026, 9, 16, 13, 0, 0);

  const blocked = await handleContactAcknowledgment(
    makeEvent({ email: "unlisted@acme-builders.org" }),
    { env: previewEnv, now, getStore: () => store, createTransport: transport.factory, log: () => {} },
  );
  assert.deepEqual(blocked, { outcome: "blocked", reason: "controlled-test-recipient-not-allowed" });
  assert.equal(transport.sent.length, 0);

  const enAllowed = await handleContactAcknowledgment(
    makeEvent({ "form-name": "contact", email: "owner+en@zimbul-test.org" }),
    { env: previewEnv, now, getStore: () => store, createTransport: transport.factory, log: () => {} },
  );
  assert.deepEqual(enAllowed, { outcome: "sent", language: "en", mode: "controlled-test" });

  const frAllowed = await handleContactAcknowledgment(
    makeEvent({ "form-name": "contact-fr", email: "owner+fr@zimbul-test.org" }),
    { env: previewEnv, now, getStore: () => store, createTransport: transport.factory, log: () => {} },
  );
  assert.deepEqual(frAllowed, { outcome: "sent", language: "fr", mode: "controlled-test" });
  assert.equal(transport.sent.length, 2);
});

test("sender defaults to validated SMTP_USER when SMTP_FROM is omitted, and fails closed if SMTP_USER is not an email", async () => {
  const noFromEnv = validProductionEnv({
    SMTP_FROM: "",
    SMTP_USER: "Contact@ZimbulApps.com",
    SMTP_REPLY_TO: "",
  });
  const resolved = resolveSmtpConfig(noFromEnv);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.config.from, "Zimbul Apps <contact@zimbulapps.com>");
  assert.equal(resolved.config.fromEmail, "contact@zimbulapps.com");
  assert.equal(resolved.config.senderSource, "smtp-user-default");
  assert.equal(resolved.config.requireTls, true);

  const store = createMockBlobStore();
  const transport = createMockTransport();
  const sentRes = await handleContactAcknowledgment(makeEvent(), {
    env: noFromEnv,
    now: () => Date.UTC(2026, 9, 16, 12, 0, 0),
    getStore: () => store,
    createTransport: transport.factory,
    log: () => {},
  });
  assert.equal(sentRes.outcome, "sent");
  assert.equal(transport.sent[0].message.from, "Zimbul Apps <contact@zimbulapps.com>");

  const selfRes = await handleContactAcknowledgment(
    makeEvent({ email: "contact@zimbulapps.com", message: "Loop test" }),
    {
      env: noFromEnv,
      now: () => Date.UTC(2026, 9, 16, 12, 5, 0),
      getStore: () => store,
      createTransport: transport.factory,
      log: () => {},
    },
  );
  assert.deepEqual(selfRes, { outcome: "blocked", reason: "blocked-self-address" });

  const nonEmailUser = resolveSmtpConfig(validProductionEnv({ SMTP_FROM: "", SMTP_USER: "smtp-apikey-user" }));
  assert.deepEqual(nonEmailUser, { ok: false, reason: "smtp-from-invalid" });
});

test("encrypted authenticated SMTP is mandatory and plaintext downgrade is rejected", () => {
  assert.deepEqual(
    resolveSmtpConfig(validProductionEnv({ SMTP_REQUIRE_TLS: "false" })),
    { ok: false, reason: "smtp-tls-required" },
  );
  assert.deepEqual(
    resolveSmtpConfig(validProductionEnv({ SMTP_IGNORE_TLS: "true" })),
    { ok: false, reason: "smtp-tls-required" },
  );
  assert.deepEqual(
    resolveSmtpConfig(validProductionEnv({ SMTP_USER: "" })),
    { ok: false, reason: "smtp-credentials-missing" },
  );
  assert.deepEqual(
    resolveSmtpConfig(validProductionEnv({ SMTP_PASS: "" })),
    { ok: false, reason: "smtp-credentials-missing" },
  );
  assert.throws(
    () => createSmtpTransport({ host: "smtp.test", port: 587, secure: false, requireTls: false, user: "u", pass: "p" }),
    { code: "ETLS" },
  );
  assert.throws(
    () => createSmtpTransport({ host: "smtp.test", port: 587, secure: false, requireTls: true, user: "", pass: "" }),
    { code: "EAUTH" },
  );
});

test("controlled-test allowlist validation fails closed on wildcards, malformed entries, or role addresses", () => {
  assert.deepEqual(
    resolvePolicyConfig({ AUTO_REPLY_MODE: "staging" }),
    { ok: false, reason: "policy-mode-invalid" },
  );
  assert.deepEqual(
    resolvePolicyConfig({ AUTO_REPLY_MODE: "controlled-test" }),
    { ok: false, reason: "test-recipients-invalid" },
  );
  assert.deepEqual(
    resolvePolicyConfig({ AUTO_REPLY_MODE: "controlled-test", AUTO_REPLY_TEST_RECIPIENTS: "*@zimbulapps.com" }),
    { ok: false, reason: "test-recipients-invalid" },
  );
  assert.deepEqual(
    resolvePolicyConfig({ AUTO_REPLY_MODE: "controlled-test", AUTO_REPLY_TEST_RECIPIENTS: "owner@zimbulapps.com,not-an-email" }),
    { ok: false, reason: "test-recipients-invalid" },
  );
  assert.deepEqual(
    resolvePolicyConfig({ AUTO_REPLY_MODE: "controlled-test", AUTO_REPLY_TEST_RECIPIENTS: "noreply@zimbulapps.com" }),
    { ok: false, reason: "test-recipients-invalid" },
  );
});

test("inline automatic deletion is hard-disabled and never runs even under concurrent events with expired records", async () => {
  // Attempting to turn on inline cleanup via env fails closed
  assert.deepEqual(
    resolvePolicyConfig({
      AUTO_REPLY_MODE: "controlled-test",
      AUTO_REPLY_TEST_RECIPIENTS: "owner@zimbul-test.org",
      AUTO_REPLY_CLEANUP_ON_EVENT: "true",
    }),
    { ok: false, reason: "inline-cleanup-disabled" },
  );

  const store = createMockBlobStore();
  const transport = createMockTransport({ delayMs: 10 });
  const env = validProductionEnv();
  const oldTime = Date.UTC(2026, 8, 1, 10, 0, 0);
  const nowTime = Date.UTC(2026, 9, 16, 15, 0, 0);

  // Seed logically expired dedupe, recipient, and global records
  await store.setJSON("sub-id/old-1", { status: "sent", claimedAt: oldTime, updatedAt: oldTime, expiresAt: oldTime + 1000 });
  await store.setJSON("sub-fp/old-2", { status: "sent", claimedAt: oldTime, updatedAt: oldTime, expiresAt: oldTime + 1000 });
  await store.setJSON("rcpt/old-3", { timestamps: [oldTime], updatedAt: oldTime, expiresAt: oldTime + 1000 });
  await store.setJSON("global/2026-09-01T10", { count: 1, updatedAt: oldTime, expiresAt: oldTime + 1000 });

  // Run concurrent events; zero physical deletions may occur inline
  const results = await Promise.all([
    handleContactAcknowledgment(makeEvent({ email: "alpha@acme-builders.org", message: "Concurrent 1" }), {
      env, now: () => nowTime, getStore: () => store, createTransport: transport.factory, log: () => {},
    }),
    handleContactAcknowledgment(makeEvent({ email: "beta@acme-builders.org", message: "Concurrent 2" }), {
      env, now: () => nowTime, getStore: () => store, createTransport: transport.factory, log: () => {},
    }),
    handleContactAcknowledgment(makeEvent({ email: "gamma@acme-builders.org", message: "Concurrent 3" }), {
      env, now: () => nowTime, getStore: () => store, createTransport: transport.factory, log: () => {},
    }),
  ]);

  assert.deepEqual(results.map((r) => r.outcome), ["sent", "sent", "sent"]);
  assert.equal(store.deleteCalls, 0);
  assert.equal(store.map.has("sub-id/old-1"), true);
  assert.equal(store.map.has("sub-fp/old-2"), true);
  assert.equal(store.map.has("rcpt/old-3"), true);
  assert.equal(store.map.has("global/2026-09-01T10"), true);
});

test("explicit quiesced maintenance cleanup requires operator approval and protects active and mutable keys by default", async () => {
  const store = createMockBlobStore();
  const transport = createMockTransport();
  const env = validProductionEnv({
    AUTO_REPLY_DEDUPE_WINDOW_MS: String(24 * 60 * 60 * 1000),
    AUTO_REPLY_RECIPIENT_COOLDOWN_MS: String(24 * 60 * 60 * 1000),
    AUTO_REPLY_RECIPIENT_WINDOW_MS: String(7 * 24 * 60 * 60 * 1000),
    AUTO_REPLY_RETENTION_GRACE_MS: String(60 * 60 * 1000),
  });
  const { policy } = resolvePolicyConfig(env);
  const t0 = Date.UTC(2026, 9, 1, 10, 0, 0);

  const r1 = await handleContactAcknowledgment(makeEvent({}, { id: "sub-retain-1" }), {
    env,
    now: () => t0,
    getStore: () => store,
    createTransport: transport.factory,
    log: () => {},
  });
  assert.equal(r1.outcome, "sent");
  await store.setJSON("sub-fp/corrupt-entry", { status: "sent" });

  // Without operatorApprovedQuiesced: true -> fails closed with 0 deletes
  const denied = await cleanupExpiredRecords(store, {
    nowMs: t0 + 10 * 24 * 60 * 60 * 1000,
    policy,
  });
  assert.deepEqual(denied, {
    ok: false,
    reason: "operator-quiescence-approval-required",
    dryRun: false,
    scanned: 0,
    eligible: 0,
    deleted: 0,
    skippedActive: 0,
    errors: 0,
    hasMore: false,
    nextCursors: {},
    byPrefix: {},
  });
  assert.equal(store.deleteCalls, 0);

  // With operatorApprovedQuiesced: true ONLY -> deletes immutable expired global/ bucket, leaves mutable keys untouched
  const globalOnly = await cleanupExpiredRecords(store, {
    nowMs: t0 + 10 * 24 * 60 * 60 * 1000,
    policy,
    operatorApprovedQuiesced: true,
  });
  assert.equal(globalOnly.ok, true);
  assert.equal(globalOnly.deleted, 1);
  assert.equal(store.map.has("global/2026-10-01T10"), false);
  assert.equal([...store.map.keys()].some((k) => k.startsWith("rcpt/")), true);
  assert.equal([...store.map.keys()].some((k) => k.startsWith("sub-id/")), true);

  // Inside active dedupe/window -> even with allowMutableKeyDeletion: true, active records are never deleted
  const stillActive = await cleanupExpiredRecords(store, {
    nowMs: t0 + 23 * 60 * 60 * 1000,
    policy,
    operatorApprovedQuiesced: true,
    allowMutableKeyDeletion: true,
  });
  assert.equal(stillActive.deleted, 0);

  // Past 7d recipient window + 1h grace with explicit quiesced approval + mutable opt-in -> deletes expired mutable keys, keeps corrupt record
  const fullQuiesced = await cleanupExpiredRecords(store, {
    nowMs: t0 + 7 * 24 * 60 * 60 * 1000 + 2 * 60 * 60 * 1000,
    policy,
    operatorApprovedQuiesced: true,
    allowMutableKeyDeletion: true,
  });
  assert.equal(fullQuiesced.ok, true);
  assert.equal(fullQuiesced.deleted, 3); // sub-id, sub-fp, rcpt
  assert.equal(store.map.has("sub-fp/corrupt-entry"), true);
  assert.equal(isRecordSafeToDelete("other/key", { expiresAt: 1 }, t0, policy), false);
});

test("realistic Netlify FormSubmittedEvent fixtures match actual index.html and fr/index.html form fields", async () => {
  const enHtml = fs.readFileSync(path.join(REPO_ROOT, "index.html"), "utf8");
  const frHtml = fs.readFileSync(path.join(REPO_ROOT, "fr", "index.html"), "utf8");

  for (const field of ["form-name", "contact-form-id", "name", "email", "company", "industry", "locations", "employees", "priority", "message"]) {
    assert.ok(enHtml.includes(`name="${field}"`), `English form missing field ${field}`);
    assert.ok(frHtml.includes(`name="${field}"`), `French form missing field ${field}`);
  }
  assert.ok(enHtml.includes('name="contact-form-id" value="contact"'));
  assert.ok(frHtml.includes('name="contact-form-id" value="contact-fr"'));

  const store = createMockBlobStore();
  const transport = createMockTransport();
  const logs = [];
  const env = validProductionEnv();

  // Representative live Netlify FormSubmittedEvent payloads omit the reserved "form-name"
  // intake field from event.data and carry only non-reserved HTML fields such as contact-form-id.
  const enFixture = {
    data: {
      "contact-form-id": "contact",
      name: "Morgan Ellis",
      email: "morgan.ellis@northstar-ops.org",
      company: "Northstar Operations",
      industry: "Multi-site HVAC",
      locations: "6–15",
      employees: "50–249",
      priority: "Operational performance",
      message: "Looking to benchmark margin leakage across 8 branches.",
    },
  };
  const enRes = await handleContactAcknowledgment(enFixture, {
    env,
    now: () => Date.UTC(2026, 9, 16, 14, 0, 0),
    getStore: () => store,
    createTransport: transport.factory,
    log: (r) => logs.push(r),
  });
  assert.deepEqual(enRes, { outcome: "sent", language: "en", mode: "production" });

  const frFixture = {
    data: {
      "contact-form-id": "contact-fr",
      name: "Camille Laurent",
      email: "CAMILLE.LAURENT@Atelier-Nord.fr ",
      company: "Atelier Nord SAS",
      industry: "Services industriels",
      locations: "2–5",
      employees: "20–49",
      priority: "Gouvernance de l’IA",
      message: "Bonjour, nous souhaitons planifier un entretien confidentiel.",
    },
  };
  const frRes = await handleContactAcknowledgment(frFixture, {
    env,
    now: () => Date.UTC(2026, 9, 16, 15, 0, 0),
    getStore: () => store,
    createTransport: transport.factory,
    log: (r) => logs.push(r),
  });
  assert.deepEqual(frRes, { outcome: "sent", language: "fr", mode: "production" });

  assert.equal(transport.sent.length, 2);
  assert.equal(store.deleteCalls, 0);
  assert.equal(logs[0].formIdSource, "contact-form-id");
  assert.equal(logs[1].formIdSource, "contact-form-id");
  assert.equal(transport.sent[0].message.subject, TEMPLATES.en.subject);
  assert.equal(transport.sent[0].message.text, TEMPLATES.en.text);
  assert.equal(transport.sent[0].message.headers["Auto-Submitted"], "auto-replied");
  assert.equal(transport.sent[1].message.to, "camille.laurent@atelier-nord.fr");
  assert.equal(transport.sent[1].message.subject, TEMPLATES.fr.subject);
  assert.equal(transport.sent[1].message.text, TEMPLATES.fr.text);

  const allBodies = transport.sent.map((s) => `${s.message.subject}\n${s.message.text}\n${s.message.html}`).join("\n");
  for (const leaked of [
    "Morgan Ellis",
    "Northstar Operations",
    "Multi-site HVAC",
    "margin leakage",
    "Camille Laurent",
    "Atelier Nord SAS",
    "Services industriels",
    "entretien confidentiel",
  ]) {
    assert.equal(allBodies.includes(leaked), false, `User field leaked into email: ${leaked}`);
  }
  assertNoSensitiveData(logs, store, [
    "morgan.ellis@northstar-ops.org",
    "camille.laurent@atelier-nord.fr",
    "Northstar Operations",
    "Multi-site HVAC",
    "Atelier Nord SAS",
    "entretien confidentiel",
    env.SMTP_PASS,
  ]);
});

test("unsupported forms, malformed events, missing required fields, and honeypot are ignored", async () => {
  const cases = [
    [null, "malformed-event"],
    [{}, "malformed-event"],
    [makeEvent({ "form-name": "newsletter" }), "unsupported-form"],
    [makeEvent({ "form-name": "" }), "unsupported-form"],
    [makeEvent({ "bot-field": "spam-bot-value" }), "bot-honeypot"],
    [makeEvent({ email: "   " }), "missing-email"],
    [makeEvent({ message: "   " }), "missing-message"],
  ];

  for (const [event, expectedReason] of cases) {
    const store = createMockBlobStore();
    const transport = createMockTransport();
    const result = await handleContactAcknowledgment(event, {
      env: validProductionEnv(),
      getStore: () => store,
      createTransport: transport.factory,
      log: () => {},
    });
    assert.equal(result.outcome, "ignored");
    assert.equal(result.reason, expectedReason);
    assert.equal(transport.sent.length, 0);
  }
});

test("recipient abuse controls reject malformed, multi-recipient, header-injection, role, self, and reserved addresses", () => {
  const opts = {
    senderEmails: ["noreply@zimbulapps.com", "contact@zimbulapps.com"],
    blockedDomains: ["spam-sink.org"],
  };

  const blockedCases = [
    ["a@b.com, c@d.com", "invalid-email"],
    ["a@b.com; c@d.com", "invalid-email"],
    ["User <user@acme-builders.org>", "invalid-email"],
    ["victim@acme-builders.org\r\nBcc: evil@attacker.org", "invalid-email-control-chars"],
    ["victim@acme-builders.org\nCc: evil@attacker.org", "invalid-email-control-chars"],
    ["not-an-email", "invalid-email"],
    ["user@127.0.0.1", "invalid-email"],
    ["user@localhost", "invalid-email"],
    ["user@box.localhost", "blocked-reserved-domain"],
    ["user@site.invalid", "blocked-reserved-domain"],
    ["user@corp.local", "blocked-reserved-domain"],
    ["noreply@acme-builders.org", "blocked-role-address"],
    ["no-reply+tag@acme-builders.org", "blocked-role-address"],
    ["MAILER-DAEMON@acme-builders.org", "blocked-role-address"],
    ["postmaster@acme-builders.org", "blocked-role-address"],
    ["abuse@acme-builders.org", "blocked-role-address"],
    ["contact@zimbulapps.com", "blocked-self-address"],
    ["noreply@zimbulapps.com", "blocked-role-address"],
    ["person@spam-sink.org", "blocked-domain"],
    ["person@sub.spam-sink.org", "blocked-domain"],
  ];

  for (const [email, expectedReason] of blockedCases) {
    const res = validateRecipientEmail(email, opts);
    assert.equal(res.ok, false, `Expected ${email} to be rejected`);
    assert.equal(res.reason, expectedReason, `Unexpected reason for ${email}`);
  }

  const valid = validateRecipientEmail("  Alex.Chen+work@Acme-Builders.org ", opts);
  assert.deepEqual(valid, {
    ok: true,
    email: "alex.chen+work@acme-builders.org",
    domain: "acme-builders.org",
  });
});

test("durable deduplication blocks sequential and concurrent duplicate deliveries", async () => {
  const store = createMockBlobStore();
  const transport = createMockTransport({ delayMs: 10 });
  const logs = [];
  const env = validProductionEnv();
  const fixedNow = () => Date.UTC(2026, 9, 16, 16, 0, 0);
  const event = makeEvent({}, { id: "sub_abc123" });

  const [r1, r2, r3] = await Promise.all([
    handleContactAcknowledgment(event, {
      env,
      now: fixedNow,
      getStore: () => store,
      createTransport: transport.factory,
      log: (r) => logs.push(r),
    }),
    handleContactAcknowledgment(event, {
      env,
      now: fixedNow,
      getStore: () => store,
      createTransport: transport.factory,
      log: (r) => logs.push(r),
    }),
    handleContactAcknowledgment(event, {
      env,
      now: fixedNow,
      getStore: () => store,
      createTransport: transport.factory,
      log: (r) => logs.push(r),
    }),
  ]);

  const outcomes = [r1.outcome, r2.outcome, r3.outcome].sort();
  assert.deepEqual(outcomes, ["duplicate", "duplicate", "sent"]);
  assert.equal(transport.sent.length, 1);

  const r4 = await handleContactAcknowledgment(makeEvent(), {
    env,
    now: () => Date.UTC(2026, 9, 16, 17, 0, 0),
    getStore: () => store,
    createTransport: transport.factory,
    log: (r) => logs.push(r),
  });
  assert.deepEqual(r4, { outcome: "duplicate", reason: "duplicate-submission" });
  assert.equal(transport.sent.length, 1);
});

test("durable per-recipient cooldown and 7-day rolling cap prevent inbox bombing", async () => {
  const store = createMockBlobStore();
  const transport = createMockTransport();
  const env = validProductionEnv();
  let clock = Date.UTC(2026, 9, 1, 10, 0, 0);

  const r1 = await handleContactAcknowledgment(makeEvent({ message: "First inquiry" }), {
    env,
    now: () => clock,
    getStore: () => store,
    createTransport: transport.factory,
    log: () => {},
  });
  assert.equal(r1.outcome, "sent");

  clock += 60 * 60 * 1000;
  const r2 = await handleContactAcknowledgment(makeEvent({ message: "Second inquiry" }), {
    env,
    now: () => clock,
    getStore: () => store,
    createTransport: transport.factory,
    log: () => {},
  });
  assert.deepEqual(r2, { outcome: "rate-limited", reason: "recipient-cooldown" });

  clock += 24 * 60 * 60 * 1000;
  const r3 = await handleContactAcknowledgment(makeEvent({ message: "Third inquiry" }), {
    env,
    now: () => clock,
    getStore: () => store,
    createTransport: transport.factory,
    log: () => {},
  });
  assert.equal(r3.outcome, "sent");

  clock += 48 * 60 * 60 * 1000;
  const r4 = await handleContactAcknowledgment(makeEvent({ message: "Fourth inquiry" }), {
    env,
    now: () => clock,
    getStore: () => store,
    createTransport: transport.factory,
    log: () => {},
  });
  assert.deepEqual(r4, { outcome: "rate-limited", reason: "recipient-window-limit" });

  clock += 6 * 24 * 60 * 60 * 1000;
  const r5 = await handleContactAcknowledgment(makeEvent({ message: "Fifth inquiry" }), {
    env,
    now: () => clock,
    getStore: () => store,
    createTransport: transport.factory,
    log: () => {},
  });
  assert.equal(r5.outcome, "sent");
  assert.equal(transport.sent.length, 3);
});

test("durable global hourly circuit breaker caps multi-recipient floods", async () => {
  const store = createMockBlobStore();
  const transport = createMockTransport();
  const env = validProductionEnv({ AUTO_REPLY_GLOBAL_HOURLY_LIMIT: "2" });
  const now = () => Date.UTC(2026, 9, 16, 18, 15, 0);

  const r1 = await handleContactAcknowledgment(
    makeEvent({ email: "one@acme-builders.org", message: "Msg 1" }),
    { env, now, getStore: () => store, createTransport: transport.factory, log: () => {} },
  );
  const r2 = await handleContactAcknowledgment(
    makeEvent({ email: "two@acme-builders.org", message: "Msg 2" }),
    { env, now, getStore: () => store, createTransport: transport.factory, log: () => {} },
  );
  const r3 = await handleContactAcknowledgment(
    makeEvent({ email: "three@acme-builders.org", message: "Msg 3" }),
    { env, now, getStore: () => store, createTransport: transport.factory, log: () => {} },
  );

  assert.equal(r1.outcome, "sent");
  assert.equal(r2.outcome, "sent");
  assert.deepEqual(r3, { outcome: "rate-limited", reason: "global-hourly-limit" });
  assert.equal(transport.sent.length, 2);
});

test("durable store outage fails closed without sending email or throwing", async () => {
  const store = createMockBlobStore({ failOn: "all" });
  const transport = createMockTransport();
  const logs = [];
  const env = validProductionEnv();

  const result = await handleContactAcknowledgment(makeEvent(), {
    env,
    getStore: () => store,
    createTransport: transport.factory,
    log: (r) => logs.push(r),
  });

  assert.deepEqual(result, { outcome: "store-error", reason: "durable-store-unavailable" });
  assert.equal(transport.sent.length, 0);
  assertNoSensitiveData(logs, null, [
    "jordan.rivera@acme-builders.org",
    "Jordan Rivera",
    "Confidential inquiry",
    env.SMTP_USER,
    env.SMTP_PASS,
  ]);
});

test("SMTP delivery failure is handled cleanly without throwing, leaking secrets, or losing submission", async () => {
  const store = createMockBlobStore();
  const smtpError = Object.assign(
    new Error("535 Auth failed for contact@zimbulapps.com / jordan.rivera@acme-builders.org"),
    { code: "EAUTH", responseCode: 535 },
  );
  const transport = createMockTransport({ failWith: smtpError });
  const logs = [];
  const env = validProductionEnv();

  const result = await handleContactAcknowledgment(makeEvent(), {
    env,
    getStore: () => store,
    createTransport: transport.factory,
    log: (r) => logs.push(r),
  });

  assert.deepEqual(result, { outcome: "delivery-failed", reason: "smtp-auth-failed", mode: "production" });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].outcome, "delivery-failed");
  assert.equal(logs[0].reason, "smtp-auth-failed");

  assertNoSensitiveData(logs, store, [
    "jordan.rivera@acme-builders.org",
    "Jordan Rivera",
    "Confidential inquiry",
    env.SMTP_USER,
    env.SMTP_PASS,
  ]);
});

test("SMTP and policy configuration validation fails closed on invalid settings", () => {
  assert.equal(resolveSmtpConfig({}).ok, false);
  assert.equal(resolveSmtpConfig(validProductionEnv({ SMTP_HOST: "bad host" })).reason, "smtp-host-invalid");
  assert.equal(resolveSmtpConfig(validProductionEnv({ SMTP_PORT: "99999" })).reason, "smtp-port-invalid");
  assert.equal(resolveSmtpConfig(validProductionEnv({ SMTP_SECURE: "maybe" })).reason, "smtp-secure-invalid");
  assert.equal(
    resolveSmtpConfig(validProductionEnv({ SMTP_FROM: "Bad <a@b.com>\r\nBcc: x@y.com" })).reason,
    "smtp-from-invalid",
  );
  assert.equal(
    resolveSmtpConfig(validProductionEnv({ SMTP_REPLY_TO: "not-valid" })).reason,
    "smtp-reply-to-invalid",
  );
  assert.equal(
    resolvePolicyConfig({
      AUTO_REPLY_MODE: "controlled-test",
      AUTO_REPLY_TEST_RECIPIENTS: "owner@zimbul-test.org",
      AUTO_REPLY_GLOBAL_HOURLY_LIMIT: "0",
    }).reason,
    "policy-config-invalid",
  );

  assert.throws(() => buildAcknowledgmentMessage({ language: "es", to: "a@b.org", from: "f@b.org" }));
});

test("concurrent distinct submissions to the same recipient only allow one send via atomic CAS", async () => {
  const store = createMockBlobStore();
  const transport = createMockTransport({ delayMs: 10 });
  const env = validProductionEnv();
  const now = () => Date.UTC(2026, 9, 16, 19, 0, 0);

  const results = await Promise.all([
    handleContactAcknowledgment(makeEvent({ message: "Concurrent msg A" }), {
      env, now, getStore: () => store, createTransport: transport.factory, log: () => {},
    }),
    handleContactAcknowledgment(makeEvent({ message: "Concurrent msg B" }), {
      env, now, getStore: () => store, createTransport: transport.factory, log: () => {},
    }),
    handleContactAcknowledgment(makeEvent({ message: "Concurrent msg C" }), {
      env, now, getStore: () => store, createTransport: transport.factory, log: () => {},
    }),
  ]);

  const outcomes = results.map((r) => r.outcome).sort();
  assert.deepEqual(outcomes, ["rate-limited", "rate-limited", "sent"]);
  assert.equal(transport.sent.length, 1);
  assert.equal(store.deleteCalls, 0);
});

test("identical submission is allowed again after dedupe and cooldown windows expire", async () => {
  const store = createMockBlobStore();
  const transport = createMockTransport();
  const env = validProductionEnv();
  let clock = Date.UTC(2026, 9, 1, 12, 0, 0);

  const r1 = await handleContactAcknowledgment(makeEvent(), {
    env, now: () => clock, getStore: () => store, createTransport: transport.factory, log: () => {},
  });
  assert.equal(r1.outcome, "sent");

  clock += 25 * 60 * 60 * 1000;
  const r2 = await handleContactAcknowledgment(makeEvent(), {
    env, now: () => clock, getStore: () => store, createTransport: transport.factory, log: () => {},
  });
  assert.equal(r2.outcome, "sent");
  assert.equal(transport.sent.length, 2);
});

function validControlledTestEnv(overrides = {}) {
  return validProductionEnv({
    CONTEXT: "deploy-preview",
    AUTO_REPLY_MODE: "controlled-test",
    AUTO_REPLY_TEST_RECIPIENTS: "owner-test@example.org",
    ...overrides,
  });
}

test("reproduces live Netlify FormSubmittedEvent missing form-name failure and fails closed with privacy-safe diagnostics", async () => {
  const store = createMockBlobStore();
  const transport = createMockTransport();
  const logs = [];
  const env = validControlledTestEnv();

  // Representative sanitized payload when Netlify strips form-name and no contact-form-id exists.
  const strippedEvent = {
    data: {
      name: "Jordan Rivera",
      email: "owner-test@example.org",
      message: "Confidential operational details that must never appear in logs.",
      "weird key with spaces": "ignored-key",
    },
  };

  const res = await handleContactAcknowledgment(strippedEvent, {
    env,
    now: () => Date.UTC(2026, 11, 11, 23, 52, 31),
    getStore: () => store,
    createTransport: transport.factory,
    log: (r) => logs.push(r),
  });

  assert.deepEqual(res, { outcome: "ignored", reason: "unsupported-form" });
  assert.equal(transport.sent.length, 0);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].outcome, "ignored");
  assert.equal(logs[0].reason, "unsupported-form");
  assert.equal(logs[0].form, "missing");
  assert.equal(logs[0].formIdSource, "none");
  assert.deepEqual(logs[0].dataKeys, ["email", "message", "name"]);
  assertNoSensitiveData(logs, store, [
    "Jordan Rivera",
    "owner-test@example.org",
    "Confidential operational details",
    "ignored-key",
    env.SMTP_PASS,
  ]);
});

test("conflicting form identifiers fail closed without sending", async () => {
  const store = createMockBlobStore();
  const transport = createMockTransport();
  const logs = [];
  const env = validControlledTestEnv();

  const conflictingEvent = {
    data: {
      "contact-form-id": "contact",
      "form-name": "contact-fr",
      name: "Test User",
      email: "owner-test@example.org",
      message: "Conflicting form identifier test.",
    },
  };

  const res = await handleContactAcknowledgment(conflictingEvent, {
    env,
    now: () => Date.UTC(2026, 11, 11, 23, 55, 0),
    getStore: () => store,
    createTransport: transport.factory,
    log: (r) => logs.push(r),
  });

  assert.deepEqual(res, { outcome: "ignored", reason: "conflicting-form-id" });
  assert.equal(transport.sent.length, 0);
  assert.equal(logs[0].form, "conflict");
  assert.equal(logs[0].formIdSource, "conflict");
});

test("disabled mode emits privacy-safe diagnostic outcome and controlled-test allowlist + dedupe work via contact-form-id", async () => {
  const store = createMockBlobStore();
  const transport = createMockTransport();
  const logs = [];

  // 1. Disabled mode emits privacy-safe outcome with deployContext only
  const disabledRes = await handleContactAcknowledgment(
    {
      data: {
        "contact-form-id": "contact",
        name: "Private Name",
        email: "owner-test@example.org",
        message: "Secret message text",
      },
    },
    {
      env: { ...validControlledTestEnv(), AUTO_REPLY_ENABLED: "false", CONTEXT: "deploy-preview" },
      now: () => Date.UTC(2026, 11, 11, 23, 0, 0),
      getStore: () => store,
      createTransport: transport.factory,
      log: (r) => logs.push(r),
    },
  );
  assert.deepEqual(disabledRes, { outcome: "disabled" });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].outcome, "disabled");
  assert.equal(logs[0].deployContext, "deploy-preview");
  assertNoSensitiveData(logs, store, ["Private Name", "owner-test@example.org", "Secret message text"]);

  // 2. Enabled controlled-test via contact-form-id (without form-name): allowlist + dedupe + cooldown intact
  const env = validControlledTestEnv();
  const baseEvent = {
    data: {
      "contact-form-id": "contact-fr",
      name: "Owner Preview",
      email: "owner-test@example.org",
      message: "Test preview controlled send.",
    },
  };
  const blockedRes = await handleContactAcknowledgment(
    { data: { ...baseEvent.data, email: "not-allowed@example.org" } },
    {
      env,
      now: () => Date.UTC(2026, 11, 12, 0, 0, 0),
      getStore: () => store,
      createTransport: transport.factory,
      log: (r) => logs.push(r),
    },
  );
  assert.deepEqual(blockedRes, { outcome: "blocked", reason: "controlled-test-recipient-not-allowed" });

  const sentRes = await handleContactAcknowledgment(baseEvent, {
    env,
    now: () => Date.UTC(2026, 11, 12, 0, 1, 0),
    getStore: () => store,
    createTransport: transport.factory,
    log: (r) => logs.push(r),
  });
  assert.deepEqual(sentRes, { outcome: "sent", language: "fr", mode: "controlled-test" });

  const dupRes = await handleContactAcknowledgment(baseEvent, {
    env,
    now: () => Date.UTC(2026, 11, 12, 0, 2, 0),
    getStore: () => store,
    createTransport: transport.factory,
    log: (r) => logs.push(r),
  });
  assert.deepEqual(dupRes, { outcome: "duplicate", reason: "duplicate-submission" });
  assert.equal(transport.sent.length, 1);
});

test("F2: separates platform vs browser-field form identification, supports requirePlatformFormId, and requires name", async () => {
  // Browser-supplied contact-form-id is explicitly marked as browser-field (not platform-authoritative)
  const browserOnly = extractSubmission({
    data: { "contact-form-id": "contact", name: "Alex", email: "alex@example.org", message: "Hello" },
  });
  assert.equal(browserOnly.ok, true);
  assert.equal(browserOnly.submission.formIdTrust, "browser-field");
  assert.equal(browserOnly.submission.formIdSource, "contact-form-id");

  // Platform metadata is marked as platform
  const platformProvided = extractSubmission({
    formName: "contact-fr",
    data: { "contact-form-id": "contact-fr", name: "Alex", email: "alex@example.org", message: "Bonjour" },
  });
  assert.equal(platformProvided.ok, true);
  assert.equal(platformProvided.submission.formIdTrust, "platform");

  // When AUTO_REPLY_REQUIRE_PLATFORM_FORM_ID="true", browser-only contact-form-id fails closed
  const store = createMockBlobStore();
  const transport = createMockTransport();
  const logs = [];
  const strictRes = await handleContactAcknowledgment(
    { data: { "contact-form-id": "contact", name: "Alex", email: "owner-test@example.org", message: "Hello" } },
    {
      env: validControlledTestEnv({ AUTO_REPLY_REQUIRE_PLATFORM_FORM_ID: "true" }),
      now: () => Date.UTC(2026, 11, 12, 1, 0, 0),
      getStore: () => store,
      createTransport: transport.factory,
      log: (r) => logs.push(r),
    },
  );
  assert.deepEqual(strictRes, { outcome: "ignored", reason: "platform-form-id-required" });
  assert.equal(logs[0].formIdTrust, "browser-field");
  assert.equal(transport.sent.length, 0);

  // Missing name fails closed
  const noName = extractSubmission({
    data: { "contact-form-id": "contact", name: "   ", email: "alex@example.org", message: "Hello" },
  });
  assert.equal(noName.ok, false);
  assert.equal(noName.reason, "missing-name");
});

test("F3: fails closed on missing ETag across submission, recipient, and global CAS writes", async () => {
  const t0 = Date.UTC(2026, 11, 12, 2, 0, 0);
  const env = validControlledTestEnv();

  // Helper store that returns null/empty/undefined etag for a specified target key prefix
  function createMissingEtagStore(badPrefix, seedEntries) {
    const map = new Map(seedEntries);
    let unconditionalWrites = 0;
    return {
      get unconditionalWrites() { return unconditionalWrites; },
      async getWithMetadata(key) {
        const entry = map.get(key);
        if (!entry) return null;
        return {
          data: structuredClone(entry.data),
          etag: key.startsWith(badPrefix) ? "" : entry.etag,
          metadata: {},
        };
      },
      async setJSON(key, value, options = {}) {
        if (!options.onlyIfNew && !options.onlyIfMatch) {
          unconditionalWrites += 1;
        }
        if (options.onlyIfNew && map.has(key)) return { modified: false };
        if (options.onlyIfMatch !== undefined) {
          const ex = map.get(key);
          if (!ex || ex.etag !== options.onlyIfMatch) return { modified: false };
        }
        map.set(key, { data: structuredClone(value), etag: "etag-ok" });
        return { modified: true, etag: "etag-ok" };
      },
    };
  }

  // 1. Missing ETag on expired sub-fp/ claim replacement
  const ev = { data: { "contact-form-id": "contact", name: "Owner", email: "owner-test@example.org", message: "ETag test 1" } };
  const s1 = createMissingEtagStore("sub-fp/", []);
  const transport1 = createMockTransport();
  // Seed expired submission claim by running once at t0 - 30h, then corrupting etag via badPrefix
  const seedStore = createMockBlobStore();
  await handleContactAcknowledgment(ev, {
    env, now: () => t0 - 30 * 60 * 60 * 1000, getStore: () => seedStore, createTransport: createMockTransport().factory, log: () => {},
  });
  const subFpKey = [...seedStore.map.keys()].find((k) => k.startsWith("sub-fp/"));
  const rcptKey = [...seedStore.map.keys()].find((k) => k.startsWith("rcpt/"));
  const globalKey = `global/${new Date(t0).toISOString().slice(0, 13)}`;

  const badSubStore = createMissingEtagStore("sub-fp/", [[subFpKey, seedStore.map.get(subFpKey)]]);
  const res1 = await handleContactAcknowledgment(ev, {
    env, now: () => t0, getStore: () => badSubStore, createTransport: transport1.factory, log: () => {},
  });
  assert.deepEqual(res1, { outcome: "store-error", reason: "store-missing-etag" });
  assert.equal(transport1.sent.length, 0);
  assert.equal(badSubStore.unconditionalWrites, 0);

  // 2. Missing ETag on existing rcpt/ record
  const badRcptStore = createMissingEtagStore("rcpt/", [
    [rcptKey, { data: { timestamps: [t0 - 30 * 60 * 60 * 1000], updatedAt: t0 - 30 * 60 * 60 * 1000, expiresAt: t0 + 1000 }, etag: "e1" }],
  ]);
  const transport2 = createMockTransport();
  const res2 = await handleContactAcknowledgment(ev, {
    env, now: () => t0, getStore: () => badRcptStore, createTransport: transport2.factory, log: () => {},
  });
  assert.deepEqual(res2, { outcome: "store-error", reason: "store-missing-etag" });
  assert.equal(transport2.sent.length, 0);

  // 3. Missing ETag on existing global/ hourly bucket
  const badGlobalStore = createMissingEtagStore("global/", [
    [globalKey, { data: { count: 1, updatedAt: t0 - 1000, expiresAt: t0 + 3600000 }, etag: "e2" }],
  ]);
  const transport3 = createMockTransport();
  const res3 = await handleContactAcknowledgment(ev, {
    env, now: () => t0, getStore: () => badGlobalStore, createTransport: transport3.factory, log: () => {},
  });
  assert.deepEqual(res3, { outcome: "store-error", reason: "store-missing-etag" });
  assert.equal(transport3.sent.length, 0);
});

test("F4: bounded fair retention maintenance prevents prefix starvation, supports dryRun and cursor pagination", async () => {
  const t0 = Date.UTC(2026, 11, 12, 12, 0, 0);
  const old = t0 - 40 * 24 * 60 * 60 * 1000;
  const policy = resolvePolicyConfig(validProductionEnv()).policy;

  const entries = new Map();
  // 10 active records in sub-id/ that would starve later prefixes without fair per-prefix budgeting
  for (let i = 0; i < 10; i += 1) {
    entries.set(`sub-id/active-${i}`, { data: { status: "sent", claimedAt: t0 - 1000, updatedAt: t0 - 1000, expiresAt: t0 + 86400000 }, etag: `e-${i}` });
  }
  entries.set("rcpt/expired-1", { data: { timestamps: [old], updatedAt: old, expiresAt: old + 1000 }, etag: "r1" });
  entries.set("global/2026-10-01T00", { data: { count: 5, updatedAt: old, expiresAt: old + 1000 }, etag: "g1" });

  let deleteCalls = 0;
  const paginatedStore = {
    async list({ prefix, cursor }) {
      const all = [...entries.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const page = all.slice(start, start + 3);
      const nextCursor = start + 3 < all.length ? String(start + 3) : undefined;
      return { blobs: page.map((key) => ({ key })), ...(nextCursor ? { nextCursor } : {}) };
    },
    async getWithMetadata(key) { return entries.get(key) ?? null; },
    async delete(key) { deleteCalls += 1; entries.delete(key); },
  };

  // Dry run with maxScan=8 fairly budgets across all 4 prefixes -> finds both expired rcpt/ and global/ without deleting
  const dry = await cleanupExpiredRecords(paginatedStore, {
    nowMs: t0,
    policy,
    operatorApprovedQuiesced: true,
    allowMutableKeyDeletion: true,
    dryRun: true,
    maxScan: 8,
    maxDeletes: 5,
  });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.deleted, 0);
  assert.equal(deleteCalls, 0);
  assert.equal(dry.eligible, 2);
  assert.equal(dry.byPrefix["rcpt/"].eligible, 1);
  assert.equal(dry.byPrefix["global/"].eligible, 1);
  assert.equal(dry.hasMore, true);
  assert.equal(typeof dry.nextCursors["sub-id/"], "string");

  // Non-dry-run deletes only the 2 expired records while skipping active sub-id/ records
  const live = await cleanupExpiredRecords(paginatedStore, {
    nowMs: t0,
    policy,
    operatorApprovedQuiesced: true,
    allowMutableKeyDeletion: true,
    dryRun: false,
    maxScan: 8,
    maxDeletes: 5,
  });
  assert.equal(live.ok, true);
  assert.equal(live.deleted, 2);
  assert.equal(entries.has("rcpt/expired-1"), false);
  assert.equal(entries.has("global/2026-10-01T00"), false);
  assert.equal(entries.has("sub-id/active-0"), true);
});

test("F5 & F7: EN/FR honeypot parity and accurate bilingual privacy policy disclosures", () => {
  const enHtml = fs.readFileSync(path.join(REPO_ROOT, "index.html"), "utf8");
  const frHtml = fs.readFileSync(path.join(REPO_ROOT, "fr", "index.html"), "utf8");
  const enPrivacy = fs.readFileSync(path.join(REPO_ROOT, "privacy", "index.html"), "utf8");
  const frPrivacy = fs.readFileSync(path.join(REPO_ROOT, "fr", "privacy", "index.html"), "utf8");

  // F7: honeypot parity on both forms
  assert.ok(enHtml.includes('netlify-honeypot="bot-field"'));
  assert.ok(frHtml.includes('netlify-honeypot="bot-field"'));
  assert.ok(enHtml.includes('name="bot-field"'));
  assert.ok(frHtml.includes('name="bot-field"'));

  // F5: EN privacy removes inaccurate phone claim on contact form and discloses SMTP + pseudonymous SHA-256 Blobs
  assert.equal(enPrivacy.includes("name, company, email, phone, and message"), false);
  assert.ok(enPrivacy.includes("SMTP"));
  assert.ok(enPrivacy.includes("pseudonymous SHA-256"));
  assert.ok(enPrivacy.includes("Netlify Blobs"));

  // F5: FR privacy discloses SMTP + pseudonymous SHA-256 Blobs
  assert.ok(frPrivacy.includes("SMTP"));
  assert.ok(frPrivacy.includes("pseudonymisées"));
  assert.ok(frPrivacy.includes("Netlify Blobs"));
});

test("F9: resolves runtime deploy context via Netlify.env and process.env and fails closed on conflict", () => {
  const fakeRuntimeEnv = (val) => ({ get: (k) => (k === "CONTEXT" ? val : undefined) });

  assert.deepEqual(resolveDeployContext({ CONTEXT: "deploy-preview" }, fakeRuntimeEnv("deploy-preview")), {
    ok: true, deployContext: "deploy-preview", source: "both-agree",
  });
  assert.deepEqual(resolveDeployContext({}, fakeRuntimeEnv("deploy-preview")), {
    ok: true, deployContext: "deploy-preview", source: "netlify-env",
  });
  assert.deepEqual(resolveDeployContext({ CONTEXT: "production" }, fakeRuntimeEnv("deploy-preview")), {
    ok: false, reason: "deploy-context-conflict", deployContext: "conflict", source: "conflict",
  });

  // Production mode blocked when Netlify.env reports deploy-preview even if process.env claims production
  const res = resolvePolicyConfig(validProductionEnv(), { runtimeEnv: fakeRuntimeEnv("deploy-preview") });
  assert.deepEqual(res, { ok: false, reason: "deploy-context-conflict" });
});
