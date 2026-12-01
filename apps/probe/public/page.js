import { percentile, runProbe } from "./probe.js";

const elements = Object.fromEntries(
  [...document.querySelectorAll("[id]")].map((element) => [element.id, element]),
);
const local = ["localhost", "127.0.0.1"].includes(location.hostname);
let active;
let latest;

elements["token-field"].hidden = local;
elements.token.required = !local;

function show(report) {
  const { health, post, stream, stage, result, message } = report;
  elements.health.textContent = health ? `${health.headersMs} ms` : stage === "health" && result === "running" ? "检测中" : "—";
  elements.post.textContent = post ? `${post.headersMs} ms` : stage === "post" && result === "running" ? "检测中" : "—";
  elements.first.textContent = stream.firstEventMs === null ? "—" : `${stream.firstEventMs} ms`;
  elements.count.textContent = `${stream.count} / ${stream.expected}`;
  elements.progress.max = stream.expected;
  elements.progress.value = stream.count;
  elements.interval.textContent = stream.intervalsMs.length ? `${percentile(stream.intervalsMs, .95)} ms` : "—";
  elements.longest.textContent = stream.intervalsMs.length ? `${Math.max(...stream.intervalsMs)} ms` : "—";
  elements.disconnects.textContent = String(stream.disconnects);
  elements.status.dataset.result = result;

  const irregular = stream.intervalsMs.filter((interval) => interval < 150 || interval > 2_000).length;
  const running = { health: "正在连接服务…", post: "正在校验中文测试样本…", stream: "正在接收流事件，请保持页面在前台。" };
  elements.status.textContent = message ?? (result === "running" ? running[stage] : irregular
    ? `已收齐事件，${irregular} 次间隔短于 150 ms 或长于 2 秒。`
    : "已按顺序收齐全部事件。");
}

elements.duration.addEventListener("change", () => {
  if (!latest) {
    elements.count.textContent = `0 / ${elements.duration.value}`;
    elements.progress.max = Number(elements.duration.value);
  }
});

elements.settings.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (active) return;

  const controls = [elements.start, elements.duration, elements.token, elements.network];
  controls.forEach((control) => { control.disabled = true; });
  elements.stop.hidden = false;
  elements.save.disabled = true;
  latest = undefined;
  active = new AbortController();
  const network = elements.network.value;
  try {
    const report = await runProbe({
      baseUrl: location.origin,
      seconds: Number(elements.duration.value),
      token: elements.token.value.trim(),
      signal: active.signal,
      onUpdate: show,
    });
    latest = { ...report, network };
  } catch (error) {
    elements.status.dataset.result = "failed";
    elements.status.textContent = error.message;
  } finally {
    controls.forEach((control) => { control.disabled = false; });
    elements.stop.hidden = true;
    elements.save.disabled = !latest;
    active = undefined;
  }
});

elements.stop.addEventListener("click", () => active?.abort());
window.addEventListener("pagehide", () => active?.abort());
elements.save.addEventListener("click", () => {
  if (!latest) return;
  const blob = new Blob([JSON.stringify(latest, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `kuroneko-probe-${latest.startedAt.replaceAll(":", "-")}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
});
