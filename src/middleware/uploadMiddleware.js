import multer from "multer";
import { MAX_UPLOAD_FILE_SIZE, ALLOWED_UPLOAD_MIME_TYPES } from "../utils/constants.js";

/**
 * Memory storage only. Uploaded files are never written to disk; they are
 * held in memory as a Buffer and forwarded immediately to ImageBB.
 */
const storage = multer.memoryStorage();

/**
 * Accept only JPEG, PNG, and WebP by client-declared MIME type. This is a
 * first line of defense; the actual file signature is verified separately
 * by validateImageSignature because client MIME types cannot be trusted.
 */
const fileFilter = (req, file, cb) => {
  if (!ALLOWED_UPLOAD_MIME_TYPES.includes(file.mimetype)) {
    return cb(new ApiUploadError(400, "Only JPEG, PNG, and WebP images are allowed."), false);
  }
  return cb(null, true);
};

export const uploadMiddleware = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: MAX_UPLOAD_FILE_SIZE,
    files: 1,
  },
}).single("image");

/**
 * Operational error thrown by multer or upload validation.
 */
export class ApiUploadError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.name = "ApiUploadError";
    this.statusCode = statusCode;
  }
}

/**
 * Verify the actual file signature (magic bytes) rather than trusting the
 * client-provided MIME type or filename.
 *
 * Supported signatures:
 * - JPEG: FF D8 FF
 * - PNG:  89 50 4E 47
 * - WebP: RIFF....WEBP
 */
export function validateImageSignature(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    throw new ApiUploadError(400, "Invalid or unsupported image file.");
  }

  const jpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (jpeg) return "image/jpeg";

  const png =
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47;
  if (png) return "image/png";

  const riff =
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46;
  const webp =
    riff &&
    buffer.length >= 12 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50;
  if (webp) return "image/webp";

  throw new ApiUploadError(400, "Invalid or unsupported image file.");
}
