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
  handleContactAcknowledgment,
  isAutoReplyEnabled,
  isRecordSafeToDelete,
  resolvePolicyConfig,
  resolveSmtpConfig,
  validateRecipientEmail,
} from "../netlify/functions/lib/contact-acknowledgment-core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function createMockBlobStore({ failOn = null } = {}) {
  const map = new Map();
  let version = 0;

  return {
    map,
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

function validEnv(overrides = {}) {
  return {
    AUTO_REPLY_ENABLED: "true",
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
      env: validEnv({ AUTO_REPLY_ENABLED: val }),
      getStore: () => store,
      createTransport: transport.factory,
      log: (r) => logs.push(r),
    });
    assert.equal(result.outcome, "disabled");
    assert.equal(transport.sent.length, 0);
    assert.equal(logs.length, 0);
  }
  assert.equal(isAutoReplyEnabled({}), false);
  assert.equal(isAutoReplyEnabled({ AUTO_REPLY_ENABLED: "true" }), true);
});

test("sender defaults to validated SMTP_USER when SMTP_FROM is omitted, and fails closed if SMTP_USER is not an email", async () => {
  const noFromEnv = validEnv({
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

  // Sending works with defaulted sender and still blocks self-send to that SMTP_USER address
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

  // Non-email SMTP_USER without SMTP_FROM fails closed
  const nonEmailUser = resolveSmtpConfig(validEnv({ SMTP_FROM: "", SMTP_USER: "smtp-apikey-user" }));
  assert.deepEqual(nonEmailUser, { ok: false, reason: "smtp-from-invalid" });
});

test("encrypted authenticated SMTP is mandatory and plaintext downgrade is rejected", () => {
  assert.deepEqual(
    resolveSmtpConfig(validEnv({ SMTP_REQUIRE_TLS: "false" })),
    { ok: false, reason: "smtp-tls-required" },
  );
  assert.deepEqual(
    resolveSmtpConfig(validEnv({ SMTP_IGNORE_TLS: "true" })),
    { ok: false, reason: "smtp-tls-required" },
  );
  assert.deepEqual(
    resolveSmtpConfig(validEnv({ SMTP_USER: "" })),
    { ok: false, reason: "smtp-credentials-missing" },
  );
  assert.deepEqual(
    resolveSmtpConfig(validEnv({ SMTP_PASS: "" })),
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

test("fail-closed controlled-test mode allows only explicitly configured owner test recipients", async () => {
  // Invalid mode name fails closed
  assert.deepEqual(
    resolvePolicyConfig({ AUTO_REPLY_MODE: "staging" }),
    { ok: false, reason: "policy-mode-invalid" },
  );
  // Missing or invalid allowlist in controlled-test mode fails closed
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

  const store = createMockBlobStore();
  const transport = createMockTransport();
  const logs = [];
  const env = validEnv({
    AUTO_REPLY_MODE: "controlled-test",
    AUTO_REPLY_TEST_RECIPIENTS: "Owner.QA@Zimbul-Test.org, qa-fr@zimbul-test.org",
  });
  const now = () => Date.UTC(2026, 9, 16, 13, 0, 0);

  // Unlisted recipient is blocked fail-closed without sending or consuming quota
  const blocked = await handleContactAcknowledgment(
    makeEvent({ email: "external.customer@acme-builders.org" }),
    { env, now, getStore: () => store, createTransport: transport.factory, log: (r) => logs.push(r) },
  );
  assert.deepEqual(blocked, { outcome: "blocked", reason: "controlled-test-recipient-not-allowed" });
  assert.equal(transport.sent.length, 0);
  assert.equal(store.map.size, 0);

  // Listed owner test recipient is allowed (using mock transport)
  const allowed = await handleContactAcknowledgment(
    makeEvent({ email: "owner.qa@zimbul-test.org" }),
    { env, now, getStore: () => store, createTransport: transport.factory, log: (r) => logs.push(r) },
  );
  assert.deepEqual(allowed, { outcome: "sent", language: "en", mode: "controlled-test" });
  assert.equal(transport.sent.length, 1);

  // Disabled-by-default still overrides controlled-test mode
  const disabledInTest = await handleContactAcknowledgment(
    makeEvent({ email: "qa-fr@zimbul-test.org" }),
    {
      env: { ...env, AUTO_REPLY_ENABLED: "false" },
      now,
      getStore: () => store,
      createTransport: transport.factory,
      log: (r) => logs.push(r),
    },
  );
  assert.deepEqual(disabledInTest, { outcome: "disabled" });
  assert.equal(transport.sent.length, 1);

  assertNoSensitiveData(logs, store, [
    "external.customer@acme-builders.org",
    "owner.qa@zimbul-test.org",
    "qa-fr@zimbul-test.org",
    env.SMTP_PASS,
  ]);
});

test("bounded retention and safe cleanup delete only expired metadata and never undermine active guards", async () => {
  const store = createMockBlobStore();
  const transport = createMockTransport();
  const logs = [];
  const env = validEnv({
    AUTO_REPLY_DEDUPE_WINDOW_MS: String(24 * 60 * 60 * 1000),
    AUTO_REPLY_RECIPIENT_COOLDOWN_MS: String(24 * 60 * 60 * 1000),
    AUTO_REPLY_RECIPIENT_WINDOW_MS: String(7 * 24 * 60 * 60 * 1000),
    AUTO_REPLY_RETENTION_GRACE_MS: String(60 * 60 * 1000),
    AUTO_REPLY_CLEANUP_ON_EVENT: "false",
  });
  const { policy } = resolvePolicyConfig(env);
  const t0 = Date.UTC(2026, 9, 1, 10, 0, 0);

  // Create active dedupe, recipient, and global records at t0
  const r1 = await handleContactAcknowledgment(makeEvent({}, { id: "sub-retain-1" }), {
    env,
    now: () => t0,
    getStore: () => store,
    createTransport: transport.factory,
    log: () => {},
  });
  assert.equal(r1.outcome, "sent");
  assert.equal(store.map.size, 4); // sub-id, sub-fp, rcpt, global

  // Corrupt / unparseable record must NEVER be deleted
  await store.setJSON("sub-fp/corrupt-entry", { status: "sent" });

  // At t0 + 23h (all records still active) -> 0 deleted
  const cActive = await cleanupExpiredRecords(store, {
    nowMs: t0 + 23 * 60 * 60 * 1000,
    policy,
  });
  assert.equal(cActive.deleted, 1); // only global/2026-10-01T10 expired (hour ended at t0+1h + 1h grace = t0+2h)
  assert.equal(store.map.has("global/2026-10-01T10"), false);

  // Active sub-id, sub-fp, and rcpt must still be intact; duplicate is still blocked!
  const dup = await handleContactAcknowledgment(makeEvent({}, { id: "sub-retain-1" }), {
    env,
    now: () => t0 + 23 * 60 * 60 * 1000,
    getStore: () => store,
    createTransport: transport.factory,
    log: () => {},
  });
  assert.deepEqual(dup, { outcome: "duplicate", reason: "duplicate-submission" });

  // At t0 + 24h + 30m (inside 1h grace period) -> sub-id and sub-fp STILL not deleted
  const cGrace = await cleanupExpiredRecords(store, {
    nowMs: t0 + 24 * 60 * 60 * 1000 + 30 * 60 * 1000,
    policy,
  });
  assert.equal(cGrace.deleted, 0);

  // At t0 + 25h + 1m (past 24h dedupe + 1h grace, still inside 7d recipient window) -> sub-id & sub-fp deleted, rcpt preserved!
  const cAfterDedupe = await cleanupExpiredRecords(store, {
    nowMs: t0 + 25 * 60 * 60 * 1000 + 60 * 1000,
    policy,
  });
  assert.equal(cAfterDedupe.deleted, 2);
  assert.equal(store.map.has("sub-fp/corrupt-entry"), true);
  assert.equal([...store.map.keys()].some((k) => k.startsWith("rcpt/")), true);

  // At t0 + 7d + 2h (past 7d recipient window + 1h grace) -> rcpt deleted; corrupt record still untouched
  const cAfterWindow = await cleanupExpiredRecords(store, {
    nowMs: t0 + 7 * 24 * 60 * 60 * 1000 + 2 * 60 * 60 * 1000,
    policy,
  });
  assert.equal(cAfterWindow.deleted, 1);
  assert.equal([...store.map.keys()].some((k) => k.startsWith("rcpt/")), false);
  assert.equal(store.map.has("sub-fp/corrupt-entry"), true);

  // Verify bounded maxDeletes cap
  for (let i = 0; i < 5; i += 1) {
    await store.setJSON(`global/2026-09-01T0${i}`, {
      count: 1,
      updatedAt: Date.UTC(2026, 8, 1, i, 0, 0),
      expiresAt: Date.UTC(2026, 8, 1, i + 2, 0, 0),
    });
  }
  const bounded = await cleanupExpiredRecords(store, {
    nowMs: t0 + 10 * 24 * 60 * 60 * 1000,
    policy,
    maxScan: 50,
    maxDeletes: 2,
  });
  assert.equal(bounded.deleted, 2);

  // Verify automatic post-event cleanup runs best-effort and logs only privacy-safe counts
  const autoEnv = validEnv({ AUTO_REPLY_CLEANUP_ON_EVENT: "true", AUTO_REPLY_CLEANUP_MAX_DELETES: "3" });
  const r2 = await handleContactAcknowledgment(
    makeEvent({ email: "fresh@acme-builders.org", message: "Trigger post-event cleanup" }),
    {
      env: autoEnv,
      now: () => t0 + 10 * 24 * 60 * 60 * 1000,
      getStore: () => store,
      createTransport: transport.factory,
      log: (entry) => logs.push(entry),
    },
  );
  assert.equal(r2.outcome, "sent");
  const cleanupLog = logs.find((l) => l.outcome === "cleanup");
  assert.ok(cleanupLog);
  assert.equal(cleanupLog.deleted, 3);
  assert.equal("keys" in cleanupLog, false);

  // Verify isRecordSafeToDelete rejects unknown prefixes
  assert.equal(isRecordSafeToDelete("other/key", { expiresAt: 1 }, t0, policy), false);
});

test("realistic Netlify FormSubmittedEvent fixtures match actual index.html and fr/index.html form fields", async () => {
  const enHtml = fs.readFileSync(path.join(REPO_ROOT, "index.html"), "utf8");
  const frHtml = fs.readFileSync(path.join(REPO_ROOT, "fr", "index.html"), "utf8");

  // Confirm expected form names and field names exist in actual site HTML
  for (const field of ["form-name", "name", "email", "company", "industry", "locations", "employees", "priority", "message"]) {
    assert.ok(enHtml.includes(`name="${field}"`), `English form missing field ${field}`);
    assert.ok(frHtml.includes(`name="${field}"`), `French form missing field ${field}`);
  }
  assert.ok(enHtml.includes('value="contact"'));
  assert.ok(frHtml.includes('value="contact-fr"'));

  const store = createMockBlobStore();
  const transport = createMockTransport();
  const logs = [];
  const env = validEnv();

  // Realistic English FormSubmittedEvent (strictly { data: Record<string, string> })
  const enFixture = {
    data: {
      "form-name": "contact",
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

  // Realistic French FormSubmittedEvent (strictly { data: Record<string, string> })
  const frFixture = {
    data: {
      "form-name": "contact-fr",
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
  assert.equal(transport.sent[0].message.subject, TEMPLATES.en.subject);
  assert.equal(transport.sent[0].message.text, TEMPLATES.en.text);
  assert.equal(transport.sent[0].message.headers["Auto-Submitted"], "auto-replied");
  assert.equal(transport.sent[1].message.to, "camille.laurent@atelier-nord.fr");
  assert.equal(transport.sent[1].message.subject, TEMPLATES.fr.subject);
  assert.equal(transport.sent[1].message.text, TEMPLATES.fr.text);

  // None of the qualification fields or user inputs may leak into email bodies, logs, or store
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
      env: validEnv(),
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
  const env = validEnv();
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
  const env = validEnv();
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
  const env = validEnv({ AUTO_REPLY_GLOBAL_HOURLY_LIMIT: "2" });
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
  const env = validEnv();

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
  const env = validEnv();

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
  assert.equal(resolveSmtpConfig(validEnv({ SMTP_HOST: "bad host" })).reason, "smtp-host-invalid");
  assert.equal(resolveSmtpConfig(validEnv({ SMTP_PORT: "99999" })).reason, "smtp-port-invalid");
  assert.equal(resolveSmtpConfig(validEnv({ SMTP_SECURE: "maybe" })).reason, "smtp-secure-invalid");
  assert.equal(
    resolveSmtpConfig(validEnv({ SMTP_FROM: "Bad <a@b.com>\r\nBcc: x@y.com" })).reason,
    "smtp-from-invalid",
  );
  assert.equal(
    resolveSmtpConfig(validEnv({ SMTP_REPLY_TO: "not-valid" })).reason,
    "smtp-reply-to-invalid",
  );
  assert.equal(
    resolvePolicyConfig({ AUTO_REPLY_GLOBAL_HOURLY_LIMIT: "0" }).reason,
    "policy-config-invalid",
  );
  assert.equal(
    resolvePolicyConfig({ AUTO_REPLY_CLEANUP_ON_EVENT: "maybe" }).reason,
    "policy-config-invalid",
  );

  assert.throws(() => buildAcknowledgmentMessage({ language: "es", to: "a@b.org", from: "f@b.org" }));
});

test("concurrent distinct submissions to the same recipient only allow one send via atomic CAS", async () => {
  const store = createMockBlobStore();
  const transport = createMockTransport({ delayMs: 10 });
  const env = validEnv();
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
});

test("identical submission is allowed again after dedupe and cooldown windows expire", async () => {
  const store = createMockBlobStore();
  const transport = createMockTransport();
  const env = validEnv();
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
