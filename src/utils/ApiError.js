/**
 * Operational HTTP error with explicit status code and optional validation details.
 */
export class ApiError extends Error {
  constructor(statusCode, message, errors = null) {
    super(message);
    this.name = "ApiError";
    this.statusCode = statusCode;
    if (errors) {
      this.errors = errors;
    }
  }
}

export default ApiError;
