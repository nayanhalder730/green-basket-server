import ApiError from "../utils/ApiError.js";
import { uploadMiddleware, ApiUploadError, validateImageSignature } from "../middleware/uploadMiddleware.js";
import { uploadImageToImageBB } from "../services/imageUploadService.js";

/**
 * Run a multer middleware as a Promise so it can be awaited inside an async
 * controller. Multer calls `next(error)` on validation failure.
 */
function runMiddleware(req, res, middleware) {
  return new Promise((resolve, reject) => {
    middleware(req, res, (result) => {
      if (result instanceof Error) {
        return reject(result);
      }
      return resolve(result);
    });
  });
}

/**
 * Process an already-received uploaded file: validate magic bytes, then
 * forward to ImageBB. Exported separately so it can be tested without
 * mocking multer middleware.
 */
export async function processUploadedFile(buffer, filename) {
  validateImageSignature(buffer);
  return uploadImageToImageBB({ buffer, filename });
}

/**
 * POST /api/uploads/image
 * Authenticated store managers and admins can upload a single image file.
 * The file is validated (MIME type, size, magic bytes) and forwarded to
 * ImageBB. Only safe URL metadata is returned to the client.
 */
export async function uploadImage(req, res, next) {
  try {
    await runMiddleware(req, res, uploadMiddleware);

    if (!req.file || !req.file.buffer) {
      throw new ApiError(400, "No image file provided.");
    }

    const result = await processUploadedFile(
      req.file.buffer,
      req.file.originalname
    );

    return res.status(200).json({
      success: true,
      message: "Image uploaded successfully.",
      data: result,
    });
  } catch (error) {
    // Multer size-limit errors have a specific code; map them to a clean 400.
    if (error instanceof ApiUploadError) {
      return next(new ApiError(error.statusCode, error.message));
    }
    if (error?.code === "LIMIT_FILE_SIZE") {
      return next(new ApiError(400, "Image file is too large. Maximum size is 2 MB."));
    }
    if (error?.code === "LIMIT_UNEXPECTED_FILE") {
      return next(new ApiError(400, "Exactly one image file is allowed per request."));
    }
    return next(error);
  }
}
