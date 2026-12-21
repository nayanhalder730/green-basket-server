import ApiError from "../utils/ApiError.js";

export function getGeminiApiKey() {
  const apiKey = process.env.GEMINI_API_KEY?.trim();

  if (!apiKey || apiKey === "your_gemini_api_key_here") {
    throw new ApiError(
      503,
      "The AI assistant is not configured. Please try again later."
    );
  }

  return apiKey;
}
