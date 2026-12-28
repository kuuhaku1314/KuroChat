import { durations, sample } from "./protocol.js";
import { readEvents } from "./sse.js";

const messages = {
  PROBE_UNAUTHORIZED: "请核对测试口令。",
  PROBE_DISABLED: "服务器尚未启用探针。",
  INVALID_SAMPLE: "服务器未收到完整的中文测试样本。",
};

export function percentile(values, ratio) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * ratio) - 1];
}

async function request(baseUrl, path, init) {
  const response = await fetch(new URL(path, baseUrl), {
    ...init,
    cache: "no-store",
    redirect: "error",
    credentials: "omit",
  });
  if (response.ok) return response;
  const body = await response.json().catch(() => null);
  const message = Object.hasOwn(messages, body?.code) ? messages[body.code] : "";
  throw new Error(`HTTP ${response.status} ${message}`.trim());
}

export async function runProbe({ baseUrl, seconds, token = "", signal, onUpdate = () => {} }) {
  const origin = new URL(baseUrl);
  const loopback = ["localhost", "127.0.0.1"].includes(origin.hostname);
  if (!durations.includes(seconds)) throw new Error("请选择 120 秒或 300 秒。");
  if (origin.protocol !== "https:" && !(origin.protocol === "http:" && loopback)) {
    throw new Error("请通过 HTTPS 打开测试页。");
  }

  const controller = new AbortController();
  const cancel = () => controller.abort(new DOMException("已手动停止。", "AbortError"));
  const report = {
    startedAt: new Date().toISOString(),
    host: origin.host,
    result: "running",
    stage: "health",
    health: null,
    post: null,
    stream: {
      expected: seconds, requestId: null, headersMs: null, firstEventMs: null, durationMs: null,
      intervalsMs: [], sourceIntervalsMs: [], disconnects: 0, count: 0,
    },
  };
  const stream = report.stream;
  const authorization = token ? { Authorization: `Bearer ${token}` } : {};
  let timer;
  let streamStart;

  const setTimeoutFor = (ms, message) => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new DOMException(message, "TimeoutError")), ms);
  };

  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();

  try {
    onUpdate(report);
    setTimeoutFor(12_000, "HTTPS 健康检查超时。");
    let start = performance.now();
    const health = await request(origin, "/health", { signal: controller.signal });
    const healthMs = Math.round(performance.now() - start);
    const status = await health.json();
    if (status?.ok !== true || typeof status.version !== "string" || typeof status.requestId !== "string") {
      throw new Error("健康检查返回格式异常。");
    }
    report.health = { headersMs: healthMs, requestId: status.requestId, version: status.version, colo: status.colo };

    report.stage = "post";
    onUpdate(report);
    setTimeoutFor(12_000, "POST 测试超时。");
    start = performance.now();
    const post = await request(origin, "/probe/echo", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authorization },
      body: JSON.stringify({ sample }),
      signal: controller.signal,
    });
    const postMs = Math.round(performance.now() - start);
    const echoed = await post.json();
    const input = new TextEncoder().encode(sample);
    const digest = await crypto.subtle.digest("SHA-256", input);
    const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (echoed?.bytes !== input.byteLength || echoed.sha256 !== sha256 || typeof echoed.requestId !== "string") {
      throw new Error("POST 返回的样本摘要不匹配。");
    }
    report.post = { headersMs: postMs, requestId: echoed.requestId, sampleBytes: echoed.bytes };

    report.stage = "stream";
    onUpdate(report);
    setTimeoutFor(12_000, "SSE 首事件超时。");
    streamStart = performance.now();
    const response = await request(origin, `/probe/stream?seconds=${seconds}`, {
      headers: { Accept: "text/event-stream", ...authorization },
      signal: controller.signal,
    });
    stream.headersMs = Math.round(performance.now() - streamStart);
    stream.requestId = response.headers.get("X-Request-Id");
    if (!response.headers.get("Content-Type")?.startsWith("text/event-stream") || !response.body || !stream.requestId) {
      await response.body?.cancel();
      throw new Error("服务器未返回预期的 SSE 响应。");
    }

    let lastArrival;
    let lastSource;
    for await (const { event, data } of readEvents(response.body)) {
      const arrived = performance.now();
      if (arrived - streamStart > (seconds + 45) * 1_000) throw new Error("SSE 总时长超出预期。");
      const payload = JSON.parse(data);
      if (!payload || typeof payload !== "object") throw new Error("服务器返回了无法识别的事件。");
      if (event === "done") {
        if (stream.count !== seconds || payload.count !== seconds || payload.requestId !== stream.requestId) {
          throw new Error("SSE 结束事件与已收到的序号不匹配。");
        }
        report.result = "completed";
        break;
      }

      if (event !== "tick" || payload.sequence !== stream.count + 1 || stream.count >= seconds ||
          payload.sample !== sample || !Number.isSafeInteger(payload.timestamp)) {
        throw new Error(`SSE 事件格式或序号异常，最后收到 #${stream.count}。`);
      }
      if (lastArrival === undefined) {
        stream.firstEventMs = Math.round(arrived - streamStart);
      } else {
        stream.intervalsMs.push(Math.round(arrived - lastArrival));
        stream.sourceIntervalsMs.push(payload.timestamp - lastSource);
      }
      stream.count = payload.sequence;
      lastArrival = arrived;
      lastSource = payload.timestamp;
      setTimeoutFor(12_000, `SSE 已连续 12 秒未收到事件，最后收到 #${stream.count}。`);
      onUpdate(report);
    }
    if (report.result !== "completed") throw new Error(`SSE 提前断开，最后收到 #${stream.count}。`);
  } catch (error) {
    const cause = controller.signal.aborted ? controller.signal.reason : error;
    report.result = cause?.name === "AbortError" ? "stopped" : "failed";
    report.message = cause instanceof TypeError ? "连接失败，请检查网络或服务地址。" : cause?.message ?? "测试失败。";
    if (report.result === "failed" && stream.requestId) stream.disconnects = 1;
  } finally {
    if (streamStart !== undefined) stream.durationMs = Math.round(performance.now() - streamStart);
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
  onUpdate(report);
  return report;
}
