import { getGeminiApiKey } from "../config/geminiConfig.js";
import {
  getAssistantCatalogContext,
  hydrateAssistantResponse,
} from "../services/assistantCatalogService.js";
import { geminiService } from "../services/geminiService.js";
import ApiError from "../utils/ApiError.js";

const MAX_MESSAGE_LENGTH = 1000;
const MAX_HISTORY_TURNS = 6;
const MAX_HISTORY_ITEM_LENGTH = 800;
const MAX_HISTORY_TOTAL_LENGTH = 4000;
const REQUEST_FIELDS = new Set(["message", "history"]);
const HISTORY_FIELDS = new Set(["role", "content"]);

function assertOnlyFields(value, allowedFields, message) {
  const unsupported = Object.keys(value).filter(
    (key) => !allowedFields.has(key)
  );
  if (unsupported.length > 0) {
    throw new ApiError(400, message);
  }
}

function validateRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "Request body must be a JSON object.");
  }
  assertOnlyFields(
    body,
    REQUEST_FIELDS,
    "Only message and history fields are supported."
  );

  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message || message.length > MAX_MESSAGE_LENGTH) {
    throw new ApiError(
      400,
      `message must contain 1 to ${MAX_MESSAGE_LENGTH} characters.`
    );
  }

  const rawHistory = body.history === undefined ? [] : body.history;
  if (!Array.isArray(rawHistory) || rawHistory.length > MAX_HISTORY_TURNS) {
    throw new ApiError(
      400,
      `history must contain no more than ${MAX_HISTORY_TURNS} messages.`
    );
  }

  let historyLength = 0;
  const history = rawHistory.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new ApiError(400, "Each history item must be an object.");
    }
    assertOnlyFields(
      entry,
      HISTORY_FIELDS,
      "History items may contain only role and content."
    );

    const content =
      typeof entry.content === "string" ? entry.content.trim() : "";
    if (
      !["user", "assistant"].includes(entry.role) ||
      !content ||
      content.length > MAX_HISTORY_ITEM_LENGTH
    ) {
      throw new ApiError(
        400,
        `Each history item requires a user or assistant role and 1 to ${MAX_HISTORY_ITEM_LENGTH} content characters.`
      );
    }
    historyLength += content.length;
    return { role: entry.role, content };
  });

  if (historyLength + message.length > MAX_HISTORY_TOTAL_LENGTH) {
    throw new ApiError(
      400,
      `message and history cannot exceed ${MAX_HISTORY_TOTAL_LENGTH} characters in total.`
    );
  }

  return { message, history };
}

export async function postAssistantMessage(req, res, next) {
  try {
    const { message, history } = validateRequest(req.body);
    getGeminiApiKey();

    const catalogue = await getAssistantCatalogContext({ message, history });
    const generated = await geminiService.generateAssistantResponse({
      message,
      history,
      catalogue,
    });
    const data = await hydrateAssistantResponse(generated, catalogue);

    return res.status(200).json({
      success: true,
      message: "Assistant response generated.",
      data,
    });
  } catch (error) {
    if (error instanceof ApiError) {
      return next(error);
    }

    return next(
      new ApiError(
        503,
        "The AI assistant is temporarily unavailable. Please try again later."
      )
    );
  }
}
