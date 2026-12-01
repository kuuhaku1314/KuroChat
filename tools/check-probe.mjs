import { percentile, runProbe } from "../apps/probe/public/probe.js";

const [origin = "http://127.0.0.1:8787", seconds = "120"] = process.argv.slice(2);
const controller = new AbortController();
process.once("SIGINT", () => controller.abort());

try {
  const report = await runProbe({
    baseUrl: origin,
    seconds: Number(seconds),
    token: process.env.KURONEKO_PROBE_TOKEN,
    signal: controller.signal,
  });
  const intervals = report.stream.intervalsMs;
  const stats = {
    p50Ms: percentile(intervals, .5),
    p95Ms: percentile(intervals, .95),
    longestMs: intervals.length ? Math.max(...intervals) : null,
    shortIntervals: intervals.filter((ms) => ms < 150).length,
    longIntervals: intervals.filter((ms) => ms > 2_000).length,
  };
  console.log(JSON.stringify({ ...report, stats }, null, 2));
  if (report.result !== "completed") process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
