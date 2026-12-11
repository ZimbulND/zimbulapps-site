// Netlify verified form event; no public HTTP handler.
export default {
  async formSubmitted(event) {
    if (process.env.AUTO_REPLY_ENABLED !== "true") return;
    // Activation deliberately blocked until durable deduplication,
    // recipient abuse controls and SMTP transport are independently verified.
    console.warn("Contact acknowledgment activation blocked: verification required");
  }
};
