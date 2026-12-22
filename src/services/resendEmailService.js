const RESEND_EMAILS_URL = "https://api.resend.com/emails";
const RESEND_TIMEOUT_MS = 10 * 1000;

export class EmailServiceError extends Error {
  constructor(code, message = "Email service error") {
    super(message);
    this.name = "EmailServiceError";
    this.code = code;
  }
}

function isPlaceholder(value) {
  if (typeof value !== "string") return false;

  const trimmed = value.trim();
  if (!trimmed) return true;

  return /^your_.*_here$/i.test(trimmed) || /^changeme$/i.test(trimmed);
}

function isValidEmail(value) {
  return typeof value === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

/**
 * True only when all server-side Resend settings are present and usable.
 * Configuration values are never returned or logged.
 */
export function isEmailConfigured() {
  const apiKey = process.env.RESEND_API_KEY;
  const fromAddress = process.env.EMAIL_FROM_ADDRESS;
  const fromName = process.env.EMAIL_FROM_NAME;

  return (
    !isPlaceholder(apiKey) &&
    isValidEmail(fromAddress) &&
    !isPlaceholder(fromName)
  );
}

function getResendFrom() {
  const fromName = process.env.EMAIL_FROM_NAME.trim();
  const fromAddress = process.env.EMAIL_FROM_ADDRESS.trim();

  return `${fromName} <${fromAddress}>`;
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (character) => {
    const entities = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[character];
  });
}

/**
 * Build a small GreenBasket-branded email with an HTML button and a plain-text
 * fallback. The reset URL is intentionally never logged.
 */
export function buildPasswordResetEmail({ resetUrl, expiresInMinutes = 30 }) {
  const safeUrl = escapeHtml(resetUrl);
  const subject = "Reset your GreenBasket password";

  const text = [
    "GreenBasket",
    "",
    "Reset your password",
    "",
    "We received a request to reset the password for your GreenBasket account.",
    "Open the link below to choose a new password:",
    resetUrl,
    "",
    `This link expires in ${expiresInMinutes} minutes and can be used once.`,
    "If you did not request this, you can ignore this email; your password will not change.",
    "",
  ].join("\n");

  const html = `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:0;background:#f5f3eb;font-family:Arial,Helvetica,sans-serif;color:#213b2b;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f3eb;padding:28px 14px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#fbfaf5;border:1px solid #d9dfd4;border-radius:12px;">
            <tr>
              <td style="padding:28px 32px 8px;">
                <p style="margin:0 0 10px;font-size:12px;line-height:1.4;letter-spacing:.14em;text-transform:uppercase;color:#315b42;font-weight:bold;">GreenBasket</p>
                <h1 style="margin:0 0 14px;font-size:24px;line-height:1.25;color:#213b2b;">Reset your password</h1>
                <p style="margin:0 0 22px;font-size:15px;line-height:1.55;color:#3b4a3f;">We received a request to reset the password for your GreenBasket account. Click the button below to choose a new password.</p>
              </td>
            </tr>
            <tr>
              <td align="left" style="padding:0 32px 24px;">
                <a href="${safeUrl}" style="display:inline-block;background:#244b36;color:#ffffff;text-decoration:none;font-weight:bold;font-size:15px;padding:14px 22px;border-radius:8px;">Reset password</a>
              </td>
            </tr>
            <tr>
              <td style="padding:0 32px 30px;font-size:14px;line-height:1.55;color:#3b4a3f;">
                <p style="margin:0 0 12px;">This link expires in ${expiresInMinutes} minutes and can be used once. If you did not request this, you can ignore this email; your password will not change.</p>
                <p style="margin:0;font-size:12px;line-height:1.5;color:#5b665d;word-break:break-all;">${safeUrl}</p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;

  return { subject, html, text };
}

/**
 * Send a password-reset email through the Resend HTTP API.
 *
 * Errors are sanitized to a code so callers and logs never include the API key,
 * raw token, reset URL, recipient address, or provider response body.
 */
export async function sendPasswordResetEmail({
  to,
  resetUrl,
  expiresInMinutes = 30,
}) {
  if (!isEmailConfigured()) {
    throw new EmailServiceError("email_not_configured");
  }

  if (typeof to !== "string" || !to.trim()) {
    throw new EmailServiceError("email_invalid_recipient");
  }

  const { subject, html, text } = buildPasswordResetEmail({
    resetUrl,
    expiresInMinutes,
  });

  let response;
  try {
    response = await fetch(RESEND_EMAILS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY.trim()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: getResendFrom(),
        to: [to.trim()],
        subject,
        html,
        text,
      }),
      signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
    });
  } catch {
    throw new EmailServiceError("email_provider_unavailable");
  }

  if (!response.ok) {
    throw new EmailServiceError("email_provider_rejected");
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new EmailServiceError("email_provider_invalid_response");
  }

  if (!payload || typeof payload.id !== "string" || !payload.id) {
    throw new EmailServiceError("email_provider_invalid_response");
  }

  return payload.id;
}