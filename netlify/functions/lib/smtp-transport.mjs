import nodemailer from "nodemailer";

export function createSmtpTransport(smtpConfig) {
  if (!smtpConfig?.user || !smtpConfig?.pass) {
    throw Object.assign(new Error("Authenticated SMTP credentials are required."), { code: "EAUTH" });
  }
  if (!smtpConfig.secure && smtpConfig.requireTls !== true) {
    throw Object.assign(new Error("Encrypted SMTP transport is required."), { code: "ETLS" });
  }

  const transporter = nodemailer.createTransport({
    host: smtpConfig.host,
    port: smtpConfig.port,
    secure: Boolean(smtpConfig.secure),
    requireTLS: true,
    ignoreTLS: false,
    auth: {
      user: smtpConfig.user,
      pass: smtpConfig.pass,
    },
    connectionTimeout: smtpConfig.connectionTimeoutMs,
    greetingTimeout: smtpConfig.greetingTimeoutMs,
    socketTimeout: smtpConfig.socketTimeoutMs,
    tls: {
      minVersion: "TLSv1.2",
      rejectUnauthorized: true,
    },
  });

  return {
    async sendMail(message) {
      try {
        return await transporter.sendMail(message);
      } finally {
        transporter.close();
      }
    },
  };
}
