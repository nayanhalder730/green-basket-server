import ApiError from "../utils/ApiError.js";

const PLACEHOLDER_VALUES = new Set([
  "your_stripe_secret_key_here",
  "your_stripe_webhook_secret_here",
]);

function requireSecret(name, expectedPattern) {
  const value = process.env[name]?.trim();

  if (
    !value ||
    PLACEHOLDER_VALUES.has(value) ||
    !expectedPattern.test(value)
  ) {
    throw new ApiError(503, `${name} is not configured for Stripe payments.`);
  }

  return value;
}

function getClientUrl() {
  const value = process.env.CLIENT_URL?.trim();

  try {
    const url = new URL(value);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new Error("Invalid client URL.");
    }

    return url.toString().replace(/\/$/, "");
  } catch {
    throw new ApiError(503, "CLIENT_URL is not configured for Stripe payments.");
  }
}

export function getStripeConfig() {
  const currency = (process.env.STRIPE_CURRENCY || "usd").trim().toLowerCase();
  if (currency !== "usd") {
    throw new ApiError(
      503,
      "STRIPE_CURRENCY must be usd; other currencies require explicit minor-unit configuration."
    );
  }

  return {
    secretKey: requireSecret("STRIPE_SECRET_KEY", /^sk_(test|live)_/),
    webhookSecret: requireSecret("STRIPE_WEBHOOK_SECRET", /^whsec_/),
    clientUrl: getClientUrl(),
    currency,
  };
}

export function getStripeWebhookSecret() {
  return requireSecret("STRIPE_WEBHOOK_SECRET", /^whsec_/);
}
