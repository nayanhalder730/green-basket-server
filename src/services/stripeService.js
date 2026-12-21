import Stripe from "stripe";
import ApiError from "../utils/ApiError.js";
import { getStripeConfig, getStripeWebhookSecret } from "../config/stripeConfig.js";

let cachedClient;
let cachedSecretKey;

function getStripeClient() {
  const { secretKey } = getStripeConfig();
  if (!cachedClient || cachedSecretKey !== secretKey) {
    cachedClient = new Stripe(secretKey, { maxNetworkRetries: 2 });
    cachedSecretKey = secretKey;
  }

  return cachedClient;
}

export const stripeGateway = {
  createCheckoutSession(params, options) {
    return getStripeClient().checkout.sessions.create(params, options);
  },

  retrieveCheckoutSession(sessionId) {
    return getStripeClient().checkout.sessions.retrieve(sessionId);
  },

  constructWebhookEvent(rawBody, signature) {
    const webhookSecret = getStripeWebhookSecret();
    const stripe = getStripeClient();
    try {
      return stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
    } catch (error) {
      if (error instanceof ApiError) {
        throw error;
      }
      throw new ApiError(400, "Invalid Stripe webhook signature.");
    }
  },

  createRefund(params, options) {
    return getStripeClient().refunds.create(params, options);
  },
};
