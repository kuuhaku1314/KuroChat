import type { Message } from "./chat-model.ts";

// The model gets one of these fixed observations, never the error message,
// request ID, partial output, generated tool arguments or provider diagnostics.
function failure(code?: string) {
  switch (code) {
    case "IMAGE_CONTENT_REJECTED":
      return "绘图服务因内容限制未接受请求，没有生成新图片。具体原因未知。";
    case "IMAGE_PROMPT_REJECTED":
      return "绘图服务未接受请求，没有生成新图片。具体原因未知。";
    case "IMAGE_INVALID_REQUEST":
    case "IMAGE_TOOL_INVALID":
    case "IMAGE_INVALID_RESULT":
    case "IMAGE_PROVIDER_FAILED":
    case "IMAGE_GENERATION_TIMEOUT":
    case "IMAGE_MISSING":
    case "IMAGE_EDIT_SOURCE_REQUIRED":
    case "IMAGE_EDIT_FORBIDDEN":
    case "IMAGE_FORBIDDEN":
    case "IMAGE_ACCESS_DENIED":
    case "IMAGE_RATE_LIMITED":
    case "DAILY_IMAGE_QUOTA":
      return "用户未收到可用的新图片。";
    case "IMAGE_INSPECTION_INVALID":
    case "IMAGE_CONTEXT_LIMIT":
    case "IMAGE_RESERVATION_FAILED":
    case "WEB_IMAGE_SELECTION_INVALID":
    case "WEB_IMAGE_CONTEXT_LIMIT":
    case "WEB_IMAGE_INSPECTION_FAILED":
    case "WEB_IMAGE_RESERVATION_FAILED":
    case "WEB_IMAGE_UNAVAILABLE":
      return "未能完成参考图片的读取或处理。";
    case "GEMINI_SEARCH_NO_SOURCES":
    case "SEARCH_NO_SOURCES":
    case "SEARCH_INCOMPLETE":
    case "SEARCH_FORBIDDEN":
    case "SEARCH_RESERVATION_FAILED":
    case "SEARCH_RATE_LIMITED":
    case "SEARCH_UNAVAILABLE":
    case "INVALID_SEARCH_QUERY":
      return "联网检索未能提供可核实的结果。";
    case "PAGE_UNAVAILABLE":
    case "PAGE_RESERVATION_FAILED":
    case "PAGE_SELECTION_INVALID":
    case "PAGE_CONTEXT_LIMIT":
      return "未能取得可用的网页内容。";
    case "PAGE_ANSWER_INVALID":
      return "未能完成网页解读。";
    case "PYTHON_NOT_RUN":
    case "FILE_SANDBOX_UNAVAILABLE":
      return "未能运行代码。";
    case "PYTHON_EXECUTION_FAILED":
      return "代码执行未成功，没有可确认的执行结果。";
    case "PYTHON_INCOMPLETE":
      return "未收到可确认的代码执行结果。";
    case "ARTIFACT_UNAVAILABLE":
    case "ARTIFACT_READ_FAILED":
    case "FILE_SELECTION_INVALID":
    case "FILE_UNREADABLE":
      return "未能读取所需文件。";
    case "ARTIFACT_NOT_CREATED":
    case "ARTIFACT_EMPTY":
    case "ARTIFACT_TOO_LARGE":
    case "ARTIFACT_DELIVERY_FAILED":
    case "GEMINI_CHART_INVALID":
    case "GEMINI_MARKDOWN_INVALID":
      return "未能向用户交付可下载的文件。";
    case "ARTIFACT_TYPE_UNSUPPORTED":
    case "ARTIFACT_TRANSFER_FAILED":
    case "FILE_OUTPUT_FORBIDDEN":
      return "文件处理或传输未完成。";
    case "TOOL_ROUND_LIMIT":
    case "GEMINI_TOOL_INVALID":
    case "ASSISTANT_TOOL_INVALID":
      return "工具调用未完成。";
  }
}

export function failedToolResult(reply: Message) {
  if (reply.role !== "assistant" || (reply.status !== "failed" && reply.status !== "interrupted") ||
      reply.resumeRequestId || reply.cancelRequested || reply.replacing || reply.image) return;
  const retry = failure(reply.details?.failedAttempt?.code);
  if (retry) return `后来再次尝试时，${retry}`;
  return failure(reply.details?.code);
}

export function retainedToolResult(reply: Message) {
  if (reply.status !== "completed") return;
  const missed = failure(reply.details?.failedAttempt?.code);
  if (missed) return `后来重试时，${missed}原回复${reply.image ? "和原图" : ""}仍保留。`;
  if (reply.image && reply.details?.followupIncomplete) return "图片已交付，后续说明未完成。";
}
