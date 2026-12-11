import nodemailer from "nodemailer";

export function createSmtpTransport(smtpConfig) {
  const transporter = nodemailer.createTransport({
    host: smtpConfig.host,
    port: smtpConfig.port,
    secure: smtpConfig.secure,
    requireTLS: smtpConfig.requireTls,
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
