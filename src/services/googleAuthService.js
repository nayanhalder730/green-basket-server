import { OAuth2Client } from "google-auth-library";
import ApiError from "../utils/ApiError.js";

/**
 * Resolve Google OAuth configuration from backend environment variables.
 */
export function getGoogleOAuthConfig() {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  const isProduction =
    process.env.NODE_ENV === "production" || process.env.VERCEL === "1";
  const configuredServerUrl = process.env.SERVER_URL?.trim();
  const configuredCallbackUrl = process.env.GOOGLE_CALLBACK_URL?.trim();

  if (isProduction && !configuredCallbackUrl) {
    throw new ApiError(
      500,
      "Google OAuth callback URL must be configured explicitly in production."
    );
  }

  let redirectUri = configuredCallbackUrl;
  if (!redirectUri && configuredServerUrl) {
    redirectUri = `${configuredServerUrl.replace(/\/+$/, "")}/api/auth/google/callback`;
  }
  if (!redirectUri && !isProduction) {
    const rawPort = process.env.PORT?.trim() || "5000";
    const port = Number(rawPort);
    if (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new ApiError(500, "Local Google OAuth port is invalid.");
    }
    redirectUri = `http://localhost:${port}/api/auth/google/callback`;
  }

  let parsedRedirectUri;
  try {
    parsedRedirectUri = new URL(redirectUri);
  } catch {
    throw new ApiError(500, "Google OAuth callback URL is invalid.");
  }

  if (
    !["http:", "https:"].includes(parsedRedirectUri.protocol) ||
    !parsedRedirectUri.hostname ||
    parsedRedirectUri.username ||
    parsedRedirectUri.password ||
    parsedRedirectUri.search ||
    parsedRedirectUri.hash ||
    (isProduction && parsedRedirectUri.protocol !== "https:")
  ) {
    throw new ApiError(
      500,
      isProduction
        ? "Google OAuth callback URL must be a valid HTTPS URL in production."
        : "Google OAuth callback URL is invalid."
    );
  }

  if (
    !clientId ||
    clientId === "your_google_client_id_here" ||
    !clientSecret ||
    clientSecret === "your_google_client_secret_here"
  ) {
    throw new ApiError(500, "Google OAuth credentials are not configured.");
  }

  return { clientId, clientSecret, redirectUri: parsedRedirectUri.toString() };
}

/**
 * Instantiate an official Google OAuth2Client for the configured credentials.
 */
export function createGoogleOAuthClient() {
  const { clientId, clientSecret, redirectUri } = getGoogleOAuthConfig();
  return new OAuth2Client(clientId, clientSecret, redirectUri);
}

/**
 * Generate the Google OAuth 2.0 consent screen URL with CSRF state parameter.
 */
export function getGoogleAuthUrl(state) {
  if (!state) {
    throw new ApiError(500, "OAuth state parameter is required.");
  }

  const client = createGoogleOAuthClient();
  return client.generateAuthUrl({
    access_type: "online",
    scope: ["openid", "email", "profile"],
    state,
    prompt: "select_account",
  });
}

/**
 * Exchange an authorization code for tokens and verify the Google ID token
 * using Google's official OAuth2Client.verifyIdToken verification.
 */
export async function verifyGoogleAuthCode(code) {
  if (typeof code !== "string" || !code.trim()) {
    throw new ApiError(400, "Google authorization code is missing.");
  }

  const { clientId } = getGoogleOAuthConfig();
  const client = createGoogleOAuthClient();

  let tokens;
  try {
    const tokenResponse = await client.getToken(code.trim());
    tokens = tokenResponse?.tokens;
  } catch {
    console.warn("Google OAuth stage failed", {
      stage: "authorization_code_exchange",
      reason: "provider_rejected_or_unavailable",
    });
    throw new ApiError(
      401,
      "Invalid or expired Google authorization credentials."
    );
  }

  if (!tokens?.id_token) {
    console.warn("Google OAuth stage failed", {
      stage: "authorization_code_exchange",
      reason: "id_token_missing",
    });
    throw new ApiError(
      401,
      "Google authentication failed: ID token was not returned."
    );
  }

  let payload;
  try {
    const ticket = await client.verifyIdToken({
      idToken: tokens.id_token,
      audience: clientId,
    });
    payload = ticket.getPayload();
  } catch {
    console.warn("Google OAuth stage failed", {
      stage: "id_token_verification",
      reason: "provider_token_rejected",
    });
    throw new ApiError(
      401,
      "Google authentication failed: invalid or expired ID token."
    );
  }

  if (!payload?.sub || !payload?.email) {
    throw new ApiError(
      401,
      "Google authentication failed: incomplete user profile."
    );
  }

  if (payload.email_verified !== true) {
    throw new ApiError(
      401,
      "Google email address is not verified."
    );
  }

  const normalizedEmail = payload.email.trim().toLowerCase();
  const fallbackName = normalizedEmail.split("@")[0];
  const displayName =
    typeof payload.name === "string" && payload.name.trim().length >= 2
      ? payload.name.trim().slice(0, 80)
      : fallbackName.padEnd(2, "_").slice(0, 80);

  return {
    googleId: String(payload.sub),
    email: normalizedEmail,
    name: displayName,
    avatarUrl: payload.picture || null,
  };
}
