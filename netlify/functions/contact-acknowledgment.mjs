import { handleContactAcknowledgment } from "./lib/contact-acknowledgment-core.mjs";
import { createNetlifyBlobStore } from "./lib/durable-store.mjs";
import { createSmtpTransport } from "./lib/smtp-transport.mjs";

// Netlify platform-verified form submission event; no public HTTP handler.
export default {
  async formSubmitted(event) {
    await handleContactAcknowledgment(event, {
      runtimeEnv: globalThis.Netlify?.env ?? null,
      getStore: () => createNetlifyBlobStore(),
      createTransport: (smtpConfig) => createSmtpTransport(smtpConfig),
    });
  },
};
