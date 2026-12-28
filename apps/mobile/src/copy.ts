import type { Model, ReasoningEffort } from "@kuroneko/protocol";
import type { VoiceStyle } from "@kuroneko/protocol/voice";
import { speechProvider, transcriptionProvider } from "@kuroneko/protocol/voice";
import type { Message } from "./chat-model";

// Live search answers stay in the open conversation, including on voice turns.
export function canReadReply(reply: Message) {
  return reply.role === "assistant" && reply.status === "completed" && !reply.imageGeneration &&
    !reply.replacing && !reply.resumeRequestId && !reply.cancelRequested &&
    !reply.googleSearch && !reply.details?.googleSearch && !reply.searchSuggestionsHtml && Boolean(reply.text.trim());
}

export type EffortMeta = {
  label: string;
  short: string;
  hint: string;
};

export const effortMeta: Record<ReasoningEffort, EffortMeta> = {
  default: { label: "快速回复", short: "快速", hint: "响应最快，适合日常聊天" },
  low: { label: "轻度思考", short: "轻度", hint: "稍作整理，兼顾速度与条理" },
  medium: { label: "均衡思考", short: "均衡", hint: "适合大多数分析与写作" },
  high: { label: "深度思考", short: "深度", hint: "仔细推敲复杂问题" },
  xhigh: { label: "极致思考", short: "极致", hint: "更深入地多步推理" },
  max: { label: "最高深度", short: "最高", hint: "全力思考难题，耗时较长" },
};

export const voiceStyles: Record<VoiceStyle, string> = {
  coral: "温暖",
  alloy: "沉稳",
  sage: "亲切",
  verse: "活泼",
};

export const phaseMeta: Record<string, { text: string; icon: "think" | "search" | "image" | "time" | "calc" | "reply" | "file" }> = {
  thinking: { text: "正在思考…", icon: "think" },
  searching: { text: "正在联网查找资料…", icon: "search" },
  generating: { text: "正在组织回复…", icon: "reply" },
  image: { text: "正在绘制图片，请稍候…", icon: "image" },
  reviewing_image: { text: "正在查看成品…", icon: "image" },
  reading_web_images: { text: "正在查看图片…", icon: "image" },
  checking_time: { text: "正在核对当前时间…", icon: "time" },
  calculating: { text: "正在精确计算…", icon: "calc" },
  processing_file: { text: "正在运行 Python…", icon: "calc" },
  saving_file: { text: "正在保存文件…", icon: "file" },
};

export const instructionPresets = [
  {
    title: "直说重点",
    text: "请先说重点，有不同意见也直接告诉我。",
  },
  {
    title: "通俗耐心",
    text: "请用通俗易懂、亲切耐心的日常中文回答，避免生僻术语，重要步骤分点写清楚。",
  },
  {
    title: "理性分析",
    text: "给我建议时，请讲清楚判断的依据和需要权衡的地方。",
  },
  {
    title: "温柔陪伴",
    text: "请用温和、自然、像朋友聊天一样的语气交流，表达轻松真诚。",
  },
] as const;

export function modelDescription(model: Model): string {
  if (model.description) return model.description;
  if (__KUROCHAT_LOCAL__ && model.key === "mock") return "本地离线演示模式，用于测试聊天与图片预览";
  if (model.key === "openai-terra") return "日常问答均衡快捷，兼顾准确度与响应速度";
  if (model.key === "openai-sol") return "擅长复杂推理与深度分析，思考更透彻";
  if (model.key === "openai") return "轻快顺手的全能助手，日常对话与创作都很拿手";
  const traits: string[] = [];
  if (model.searchModes.length > 1) traits.push("联网查资料");
  if (model.vision) traits.push("看图问答");
  if (model.files) traits.push("阅读文件");
  if (model.chatImageGeneration) traits.push("对话生图");
  return traits.length ? `支持${traits.join("、")}` : "通用对话助手";
}

export function modelCapabilities(model: Model): Array<{ id: string; label: string }> {
  const list: Array<{ id: string; label: string }> = [];
  if (model.searchModes.length > 1) list.push({ id: "search", label: "联网" });
  if (model.vision) list.push({ id: "vision", label: "识图" });
  if (model.files) list.push({ id: "files", label: "文件" });
  if (model.chatImageGeneration) list.push({ id: "image", label: "画图" });
  if (model.imageEditing) list.push({ id: "edit", label: "改图" });
  if (model.fileOutput) list.push({ id: "export", label: "导出" });
  if (model.fileOutput) list.push({ id: "python", label: "运行 Python" });
  const microphone = transcriptionProvider(model);
  const speech = speechProvider(model);
  if (microphone || speech) list.push({ id: "voice", label: microphone && speech ? "语音" : microphone ? "语音输入" : "语音朗读" });
  if (model.reasoningEfforts.length > 1) list.push({ id: "reason", label: "深度思考" });
  return list;
}

export function timeGreeting(date = new Date()): { title: string; subtitle: string } {
  const hour = date.getHours();
  if (hour >= 5 && hour < 9) return { title: "早上好", subtitle: "新的一天，有什么可以帮你？" };
  if (hour >= 9 && hour < 12) return { title: "上午好", subtitle: "随时问我，文字、图片或文件都可以" };
  if (hour >= 12 && hour < 14) return { title: "中午好", subtitle: "午间轻松一下，今天想聊点什么？" };
  if (hour >= 14 && hour < 18) return { title: "下午好", subtitle: "查资料、写文字或出主意，交给我吧" };
  if (hour >= 18 && hour < 23) return { title: "晚上好", subtitle: "忙碌一天了，有什么想聊聊的吗？" };
  return { title: "夜深了", subtitle: "随时可以聊，有什么事告诉我吧" };
}

export function formatFileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.ceil(bytes / 1024))} KB`;
}

export function formatDuration(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function formatClockTime(timestamp: number): string {
  if (!Number.isFinite(timestamp)) return "";
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return "";
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function formatTimeShort(timestamp: number): string {
  const clock = formatClockTime(timestamp);
  if (!clock) return "";
  const date = new Date(timestamp);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return clock;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "昨天";
  return new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric" }).format(date);
}

export function sourceDomain(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return "";
  }
}

export function formatUsageNumber(value: number): string {
  if (value >= 10000) {
    const wan = value / 10000;
    return `${wan >= 100 ? Math.round(wan) : wan.toFixed(1).replace(/\.0$/, "")} 万`;
  }
  return value.toLocaleString("zh-CN");
}
