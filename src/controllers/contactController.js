import Contact from "../models/Contact.js";
import ApiError from "../utils/ApiError.js";

const REQUEST_FIELDS = new Set(["name", "email", "subject", "message"]);
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const LIMITS = Object.freeze({ name: 100, email: 254, subject: 120, message: 4000 });

function normalizeText(value, field) {
  if (typeof value !== "string") {
    throw new ApiError(400, `${field} must be text.`);
  }

  const normalized = value.normalize("NFKC").trim();
  if (CONTROL_CHARACTERS.test(normalized)) {
    throw new ApiError(400, `${field} contains invalid characters.`);
  }
  return normalized;
}

export function validateContactRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "Request body must be a JSON object.");
  }

  if (Object.keys(body).some((field) => !REQUEST_FIELDS.has(field))) {
    throw new ApiError(400, "Only name, email, subject, and message are supported.");
  }

  const name = normalizeText(body.name, "Name");
  const email = normalizeText(body.email, "Email").toLowerCase();
  const subject = normalizeText(body.subject, "Subject");
  const message = normalizeText(body.message, "Message");

  if (name.length < 2 || name.length > LIMITS.name) {
    throw new ApiError(400, `Name must contain 2 to ${LIMITS.name} characters.`);
  }
  if (email.length > LIMITS.email || !EMAIL_PATTERN.test(email)) {
    throw new ApiError(400, "Please provide a valid email address.");
  }
  if (subject.length < 3 || subject.length > LIMITS.subject) {
    throw new ApiError(400, `Subject must contain 3 to ${LIMITS.subject} characters.`);
  }
  if (message.length < 10 || message.length > LIMITS.message) {
    throw new ApiError(400, `Message must contain 10 to ${LIMITS.message} characters.`);
  }

  return { name, email, subject, message };
}

export function createContactHandler(ContactModel = Contact) {
  return async function createContact(req, res, next) {
    try {
      const contact = await ContactModel.create(validateContactRequest(req.body));
      return res.status(201).json({
        success: true,
        message: "Your message has been saved.",
        data: {
          id: String(contact._id),
          createdAt: contact.createdAt,
        },
      });
    } catch (error) {
      if (error instanceof ApiError) return next(error);
      if (error?.name === "ValidationError") {
        return next(new ApiError(400, "Please check the contact message details."));
      }
      return next(
        new ApiError(503, "We could not save your message right now. Please try again later.")
      );
    }
  };
}

export const createContact = createContactHandler();
