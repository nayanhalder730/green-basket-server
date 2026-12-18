import { OAuth2Client } from "google-auth-library";
import ApiError from "../utils/ApiError.js";

/**
 * Resolve Google OAuth configuration from backend environment variables.
 */
export function getGoogleOAuthConfig() {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  const port = process.env.PORT || 5000;
  const serverUrl = process.env.SERVER_URL?.trim() || `http://localhost:${port}`;
  const redirectUri =
    process.env.GOOGLE_CALLBACK_URL?.trim() ||
    `${serverUrl.replace(/\/+$/, "")}/api/auth/google/callback`;

  if (
    !clientId ||
    clientId === "your_google_client_id_here" ||
    !clientSecret ||
    clientSecret === "your_google_client_secret_here"
  ) {
    throw new ApiError(500, "Google OAuth credentials are not configured.");
  }

  return { clientId, clientSecret, redirectUri };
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
    throw new ApiError(
      401,
      "Invalid or expired Google authorization credentials."
    );
  }

  if (!tokens?.id_token) {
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
