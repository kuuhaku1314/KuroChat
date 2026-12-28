import type { Context } from "hono";
import type { GatewayError } from "@kuroneko/protocol";
import type { Device } from "./repository.ts";

export type GatewayEnv = {
  Bindings: {
    DB: D1Database;
    ARTIFACTS?: R2Bucket;
    APP_RELEASES?: R2Bucket;
    REPLIES?: DurableObjectNamespace;
    RESUMABLE_CHAT?: string;
    GLOBAL_DAILY_UNITS: string;
    MOCK_ENABLED?: string;
    DEV_WEB_ENABLED?: string;
    WEB_SEARCH_PROVIDER?: string;
    PAGE_READER_PROVIDER?: string;
    PAGE_READER_MODEL?: string;
    IMAGE_SEARCH_PROVIDER?: string;
    OPENAI_SEARCH_MODEL?: string;
    GEMINI_SEARCH_MODEL?: string;
    TITLE_PROVIDER?: string;
    MODEL_CATALOG?: unknown;
    GEMINI_ENABLED?: string;
    GEMINI_API_KEY?: string;
    GEMINI_MODEL?: string;
    GEMINI_VISION?: string;
    GEMINI_SEARCH_ENABLED?: string;
    GEMINI_IMAGE_ENABLED?: string;
    IMAGE_PROVIDER?: string;
    GEMINI_IMAGE_MODEL?: string;
    GEMINI_CODE_EXECUTION_ENABLED?: string;
    OPENAI_ENABLED?: string;
    OPENAI_API_KEY?: string;
    OPENAI_TEXT_RELAY_ORIGIN?: string;
    OPENAI_TEXT_RELAY_TOKEN?: string;
    OPENAI_VISION?: string;
    OPENAI_IMAGE_ENABLED?: string;
    OPENAI_FILE_OUTPUT_ENABLED?: string;
    OPENAI_IMAGE_MODEL?: string;
    OPENAI_VOICE_ENABLED?: string;
    VOICE_PROVIDER?: string;
    TRANSCRIPTION_PROVIDER?: string;
    SPEECH_PROVIDER?: string;
  };
  Variables: { requestId: string; device: Device };
};

export type GatewayContext = Context<GatewayEnv>;
type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 415 | 429 | 500 | 502 | 503;

export function gatewayError(requestId: string, code: string, safeMessage: string, retryable = false): GatewayError {
  return { requestId, code, safeMessage, retryable };
}

export function fail(c: GatewayContext, status: ErrorStatus, code: string, safeMessage: string, retryable = false) {
  return c.json(gatewayError(c.get("requestId"), code, safeMessage, retryable), status);
}
