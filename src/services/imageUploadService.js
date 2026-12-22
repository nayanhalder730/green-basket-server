const IMAGEBB_UPLOAD_URL = "https://api.imgbb.com/1/upload";
const IMAGEBB_TIMEOUT_MS = 30 * 1000;

export class ImageUploadServiceError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ImageUploadServiceError";
    this.code = code;
  }
}

function isPlaceholder(value) {
  if (typeof value !== "string") return true;

  const trimmed = value.trim();
  if (!trimmed) return true;

  return /^your_.*_here$/i.test(trimmed) || /^changeme$/i.test(trimmed);
}

/**
 * True only when ImageBB is configured with a non-placeholder API key.
 * The key value itself is never returned or logged.
 */
export function isImageBBConfigured() {
  return !isPlaceholder(process.env.IMAGEBB_API_KEY);
}

function buildFormData(buffer, filename) {
  const formData = new FormData();
  formData.append("key", process.env.IMAGEBB_API_KEY.trim());
  formData.append("image", new Blob([buffer]), filename);
  return formData;
}

/**
 * Forward a validated image buffer to ImageBB and return only safe fields.
 *
 * Safe fields returned: url, displayUrl, width, height, size.
 * The API key, raw provider response, and any internal details are never
 * returned to the caller or logged.
 */
export async function uploadImageToImageBB({ buffer, filename }) {
  if (!isImageBBConfigured()) {
    throw new ImageUploadServiceError(
      "image_upload_not_configured",
      "Image upload is temporarily unavailable. Please try again later."
    );
  }

  let response;
  try {
    response = await fetch(IMAGEBB_UPLOAD_URL, {
      method: "POST",
      body: buildFormData(buffer, filename),
      signal: AbortSignal.timeout(IMAGEBB_TIMEOUT_MS),
    });
  } catch {
    throw new ImageUploadServiceError(
      "image_upload_provider_unavailable",
      "Image upload is temporarily unavailable. Please try again later."
    );
  }

  if (!response.ok) {
    throw new ImageUploadServiceError(
      "image_upload_provider_rejected",
      "Image upload failed. Please try again later."
    );
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new ImageUploadServiceError(
      "image_upload_provider_invalid_response",
      "Image upload failed. Please try again later."
    );
  }

  if (
    !payload ||
    payload.success !== true ||
    !payload.data ||
    typeof payload.data.url !== "string"
  ) {
    throw new ImageUploadServiceError(
      "image_upload_provider_invalid_response",
      "Image upload failed. Please try again later."
    );
  }

  const { data } = payload;

  return {
    url: data.url,
    ...(typeof data.display_url === "string" ? { displayUrl: data.display_url } : {}),
    ...(typeof data.width === "number" ? { width: data.width } : {}),
    ...(typeof data.height === "number" ? { height: data.height } : {}),
    ...(typeof data.size === "number" ? { size: data.size } : {}),
  };
}
