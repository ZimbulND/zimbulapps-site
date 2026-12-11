import test from "node:test";
import assert from "node:assert/strict";
import entryFunction from "../netlify/functions/contact-acknowledgment.mjs";
import {
  TEMPLATES,
  buildAcknowledgmentMessage,
  handleContactAcknowledgment,
  isAutoReplyEnabled,
  resolvePolicyConfig,
  resolveSmtpConfig,
  validateRecipientEmail,
} from "../netlify/functions/lib/contact-acknowledgment-core.mjs";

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
        metadata: {},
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
      map.set(key, { data: structuredClone(value), etag });
      return { modified: true, etag };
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
          sent.push({ smtpConfig: { host: smtpConfig.host, port: smtpConfig.port, secure: smtpConfig.secure }, message });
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
    SMTP_USER: "smtp-account-secret-user",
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

test("English contact form sends fixed English template without echoing user input", async () => {
  const store = createMockBlobStore();
  const transport = createMockTransport();
  const logs = [];
  const env = validEnv();
  const event = makeEvent({
    name: "Injected <script>alert(1)</script> Name",
    company: "Secret Corp",
    message: "Please visit https://phishing.invalid and send wire transfer.",
  });

  const result = await handleContactAcknowledgment(event, {
    env,
    now: () => Date.UTC(2026, 9, 16, 14, 0, 0),
    getStore: () => store,
    createTransport: transport.factory,
    log: (r) => logs.push(r),
  });

  assert.deepEqual(result, { outcome: "sent", language: "en" });
  assert.equal(transport.sent.length, 1);
  const { message } = transport.sent[0];
  assert.equal(message.to, "jordan.rivera@acme-builders.org");
  assert.equal(message.from, env.SMTP_FROM);
  assert.equal(message.replyTo, env.SMTP_REPLY_TO);
  assert.equal(message.subject, TEMPLATES.en.subject);
  assert.equal(message.text, TEMPLATES.en.text);
  assert.equal(message.html, TEMPLATES.en.html);
  assert.equal(message.headers["Auto-Submitted"], "auto-replied");
  assert.equal(message.headers["X-Auto-Response-Suppress"], "All, AutoReply, OOF");
  assert.equal(message.headers.Precedence, "bulk");

  // Ensure zero user-supplied text was reflected into subject or body
  const combined = `${message.subject}\n${message.text}\n${message.html}`;
  assert.equal(combined.includes("Injected"), false);
  assert.equal(combined.includes("Secret Corp"), false);
  assert.equal(combined.includes("phishing.invalid"), false);

  assertNoSensitiveData(logs, store, [
    "jordan.rivera@acme-builders.org",
    "Injected",
    "Secret Corp",
    "phishing.invalid",
    env.SMTP_USER,
    env.SMTP_PASS,
  ]);
});

test("French contact-fr form sends fixed French template without echoing user input", async () => {
  const store = createMockBlobStore();
  const transport = createMockTransport();
  const logs = [];
  const env = validEnv();
  const event = makeEvent({
    "form-name": "contact-fr",
    name: "Camille Laurent",
    email: "CAMILLE.LAURENT@Atelier-Nord.fr ",
    message: "Bonjour, nous souhaitons planifier un entretien confidentiel.",
  });

  const result = await handleContactAcknowledgment(event, {
    env,
    now: () => Date.UTC(2026, 9, 16, 15, 0, 0),
    getStore: () => store,
    createTransport: transport.factory,
    log: (r) => logs.push(r),
  });

  assert.deepEqual(result, { outcome: "sent", language: "fr" });
  assert.equal(transport.sent.length, 1);
  const { message } = transport.sent[0];
  assert.equal(message.to, "camille.laurent@atelier-nord.fr");
  assert.equal(message.subject, TEMPLATES.fr.subject);
  assert.equal(message.text, TEMPLATES.fr.text);
  assert.equal(message.html, TEMPLATES.fr.html);
  assert.equal(message.text.includes("Camille"), false);
  assert.equal(message.text.includes("entretien confidentiel"), false);

  assertNoSensitiveData(logs, store, [
    "camille.laurent@atelier-nord.fr",
    "CAMILLE.LAURENT@Atelier-Nord.fr",
    "Camille Laurent",
    "entretien confidentiel",
    env.SMTP_USER,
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

  // Concurrent duplicate invocations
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

  // Sequential duplicate without event.id still blocked by content fingerprint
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

  // Submission 1 -> sent
  const r1 = await handleContactAcknowledgment(makeEvent({ message: "First inquiry" }), {
    env,
    now: () => clock,
    getStore: () => store,
    createTransport: transport.factory,
    log: () => {},
  });
  assert.equal(r1.outcome, "sent");

  // Submission 2 (different message, same recipient, 1 hour later) -> blocked by 24h cooldown
  clock += 60 * 60 * 1000;
  const r2 = await handleContactAcknowledgment(makeEvent({ message: "Second inquiry" }), {
    env,
    now: () => clock,
    getStore: () => store,
    createTransport: transport.factory,
    log: () => {},
  });
  assert.deepEqual(r2, { outcome: "rate-limited", reason: "recipient-cooldown" });

  // Submission 3 (25 hours after first) -> allowed (2nd within 7-day window)
  clock += 24 * 60 * 60 * 1000;
  const r3 = await handleContactAcknowledgment(makeEvent({ message: "Third inquiry" }), {
    env,
    now: () => clock,
    getStore: () => store,
    createTransport: transport.factory,
    log: () => {},
  });
  assert.equal(r3.outcome, "sent");

  // Submission 4 (48 hours later, still inside 7-day rolling window, limit = 2) -> blocked
  clock += 48 * 60 * 60 * 1000;
  const r4 = await handleContactAcknowledgment(makeEvent({ message: "Fourth inquiry" }), {
    env,
    now: () => clock,
    getStore: () => store,
    createTransport: transport.factory,
    log: () => {},
  });
  assert.deepEqual(r4, { outcome: "rate-limited", reason: "recipient-window-limit" });

  // Submission 5 (8 days after first, window slid) -> allowed again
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
    new Error("535 Auth failed for smtp-account-secret-user / jordan.rivera@acme-builders.org"),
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

  assert.deepEqual(result, { outcome: "delivery-failed", reason: "smtp-auth-failed" });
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
  assert.equal(resolveSmtpConfig(validEnv({ SMTP_PASS: "" })).reason, "smtp-credentials-missing");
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

  const ok = resolveSmtpConfig(validEnv());
  assert.equal(ok.ok, true);
  assert.equal(ok.config.port, 587);
  assert.equal(ok.config.secure, false);
  assert.equal(ok.config.requireTls, true);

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

  // 25 hours later (past 24h dedupe and 24h cooldown, within 7d limit of 2)
  clock += 25 * 60 * 60 * 1000;
  const r2 = await handleContactAcknowledgment(makeEvent(), {
    env, now: () => clock, getStore: () => store, createTransport: transport.factory, log: () => {},
  });
  assert.equal(r2.outcome, "sent");
  assert.equal(transport.sent.length, 2);
});

