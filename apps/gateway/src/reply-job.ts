import { DurableObject } from "cloudflare:workers";
import type { ChatEvent } from "@kuroneko/protocol";
import { deltaChunkLength, deltaFrames, replyEvent, reserveReply, runReply } from "./chat.ts";
import { queueLimitMs, replyWatchdogMs } from "./reply-limits.ts";
import type { ReplyInput } from "./chat.ts";
import { gatewayError } from "./context.ts";
import type { GatewayEnv } from "./context.ts";
import { settle } from "./repository.ts";

const replyLifetime = 7 * 86_400_000;
const inputChunkLength = 32_768;
const encoder = new TextEncoder();
const heartbeat = encoder.encode(": keep-alive\n\n");
const zeroUsage = { inputTokens: 0, outputTokens: 0 };
const maxFollowers = 6;
const preCancelLifetime = 60_000;
type Client = ReadableStreamDefaultController<Uint8Array>;
type State = {
  phase: "queued" | "running" | "finished";
  requestId: string;
  requestDigest?: string;
  deviceId?: string;
  expiresAt: number;
  imageOnly?: boolean;
};

function chunkKey(prefix: string, index: number) {
  return prefix + String(index).padStart(8, "0");
}

export class ReplyJob extends DurableObject<GatewayEnv["Bindings"]> {
  private clients = new Map<Client, number>();
  private finished = false;
  private pulse?: ReturnType<typeof setInterval>;
  private sequence = 0;
  private generation?: AbortController;

  async fetch(request: Request): Promise<Response> {
    const requestId = new URL(request.url).pathname.slice(1);
    if (request.method === "DELETE") {
      await this.ctx.blockConcurrencyWhile(() => this.stop(requestId));
      return new Response(null, { status: 204 });
    }
    const digest = request.headers.get("X-Request-Digest");
    if (request.method === "POST") {
      if (!digest) return new Response(null, { status: 400 });
      const existing = this.ctx.storage.kv.get<State>("state");
      if (!existing) {
        const input = await request.json<ReplyInput>();
        const rejected = await this.ctx.blockConcurrencyWhile(() => this.accept(input, digest));
        if (rejected) return rejected;
      }
    }
    let state = this.ctx.storage.kv.get<State>("state");
    if (!state || state.expiresAt <= Date.now()) {
      return Response.json(gatewayError(requestId, "REPLY_UNAVAILABLE", "服务端的暂存回复已过期或不存在。"), { status: 404 });
    }
    if (request.method === "POST" && state.requestDigest && state.requestDigest !== digest) {
      return Response.json(gatewayError(requestId, "REQUEST_ID_CONFLICT", "请求编号已用于其他消息，请重新发送。"), { status: 409 });
    }
    if (state.phase !== "finished" && !this.generation &&
        (state.phase === "running" || Date.now() > state.expiresAt - replyLifetime + queueLimitMs)) {
      // A reconnect after eviction must not wait for the watchdog, or replay
      // the original paid model call. Serialize recovery with cancellation.
      await this.ctx.blockConcurrencyWhile(() => this.recover());
      state = this.ctx.storage.kv.get<State>("state");
      if (!state) return Response.json(gatewayError(requestId, "REPLY_UNAVAILABLE", "暂存回复已过期。"), { status: 404 });
    }
    return this.follow(state);
  }

  private async accept(input: ReplyInput, requestDigest: string) {
    if (this.ctx.storage.kv.get("state")) return;
    const rejected = await reserveReply(this.env, input);
    if (rejected) return rejected;
    const state: State = {
      phase: "queued", requestId: input.request.requestId, requestDigest, deviceId: input.deviceId, expiresAt: Date.now() + replyLifetime,
      ...(input.request.webImageEditRetry ? { imageOnly: true } : {}),
    };
    try {
      const encoded = JSON.stringify(input);
      await this.ctx.storage.transaction(async (txn) => {
        await txn.put("state", state);
        const batchLength = 100 * inputChunkLength;
        for (let start = 0; start < encoded.length; start += batchLength) {
          const entries: Record<string, string> = {};
          for (let offset = start; offset < Math.min(encoded.length, start + batchLength); offset += inputChunkLength) {
            entries[chunkKey("in:", offset / inputChunkLength)] = encoded.slice(offset, offset + inputChunkLength);
          }
          await txn.put(entries);
        }
        await txn.setAlarm(Date.now());
      });
    } catch (error) {
      await settle(this.env.DB, input.deviceId, state.requestId, zeroUsage);
      throw error;
    }
  }

  private loadSequence() {
    const [[last] = []] = this.ctx.storage.kv.list({ prefix: "out:", reverse: true, limit: 1 });
    this.sequence = last ? Number(last.slice(4)) + 1 : 0;
  }

  private follow(state: State) {
    if (this.clients.size >= maxFollowers) {
      return Response.json(gatewayError(state.requestId, "TOO_MANY_FOLLOWERS", "此回复正在多个连接中接收，请稍后重试。", true),
        { status: 429, headers: { "Retry-After": "5" } });
    }
    this.finished = state.phase === "finished";
    if (!this.sequence) this.loadSequence();
    let client: Client;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        client = controller;
        this.clients.set(controller, 0);
        if (!this.finished) this.pulse ??= setInterval(() => this.transient(heartbeat), 15_000);
      },
      pull: controller => this.pump(controller),
      cancel: () => this.removeClient(client),
    });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform" } });
  }

  private removeClient(client: Client) {
    this.clients.delete(client);
    if (this.clients.size) return;
    if (this.pulse !== undefined) clearInterval(this.pulse);
    this.pulse = undefined;
  }

  // Each subscriber has a cursor into the same journal. A slow phone never
  // buffers a second copy of the entire reply and can skip temporary previews.
  private pump(client: Client, latest?: string) {
    let next = this.clients.get(client);
    if (next === undefined) return;
    try {
      if (next < this.sequence && (client.desiredSize ?? 0) > 0) {
        const frame = next === this.sequence - 1 && latest !== undefined
          ? latest : this.ctx.storage.kv.get<string>(chunkKey("out:", next));
        if (!frame) throw new Error("Reply frame unavailable");
        // enqueue may synchronously request the next frame in workerd.
        this.clients.set(client, ++next);
        client.enqueue(encoder.encode(frame));
      }
      if (this.finished && next === this.sequence && this.clients.has(client)) {
        client.close();
        this.removeClient(client);
      }
    } catch (error) {
      this.removeClient(client);
      client.error(error);
    }
  }

  private transient(frame: Uint8Array) {
    for (const [client, next] of this.clients) {
      if (next !== this.sequence || (client.desiredSize ?? 0) <= 0) continue;
      try { client.enqueue(frame); }
      catch { this.removeClient(client); }
    }
  }

  private append(frame: string) {
    this.ctx.storage.kv.put(chunkKey("out:", this.sequence), frame);
    this.sequence++;
    for (const client of this.clients.keys()) this.pump(client, frame);
  }

  private publish(event: ChatEvent) {
    const frame = replyEvent(event);
    // Previews are replaceable, and a late subscriber may arrive midway through a frame.
    // Only persist the final image and its position in the conversation.
    if (event.event === "image_preview") {
      this.transient(encoder.encode(frame));
      return;
    }
    if (event.event === "image_ready") this.ctx.storage.kv.put("delivered", event.data);
    this.append(frame);
  }

  private removeInput() {
    for (const [key] of this.ctx.storage.kv.list({ prefix: "in:" })) this.ctx.storage.kv.delete(key);
  }

  private async finish(state: State, event: ChatEvent<"done" | "error">, finalText?: ChatEvent<"delta">) {
    // A worker restart during the optional visual review must not turn the
    // delivered image into a failed drawing that asks the user to pay again.
    if (event.event === "error") {
      const delivered = this.ctx.storage.kv.get<ChatEvent<"image_ready">["data"]>("delivered");
      if (delivered) event = { event: "done", data: { finishReason: "stop", followupIncomplete: true,
        imageBytes: delivered.imageBytes, webImageEdit: delivered.webImageEdit } };
    }
    const frames = [...deltaFrames(finalText), replyEvent(event)];
    const expiresAt = state.deviceId ? Date.now() + replyLifetime : state.expiresAt;
    const committed = this.ctx.storage.transactionSync(() => {
      if (this.ctx.storage.kv.get<State>("state")?.phase === "finished") return false;
      frames.forEach((frame, index) => this.ctx.storage.kv.put(chunkKey("out:", this.sequence + index), frame));
      this.ctx.storage.kv.put("state", { ...state, phase: "finished", expiresAt });
      this.ctx.storage.kv.delete("delivered");
      this.removeInput();
      return true;
    });
    if (!committed) return;
    this.sequence += frames.length;
    this.finished = true;
    if (this.pulse !== undefined) clearInterval(this.pulse);
    this.pulse = undefined;
    for (const client of this.clients.keys()) this.pump(client);
    await this.ctx.storage.setAlarm(expiresAt);
  }

  private async stop(requestId: string) {
    const state = this.ctx.storage.kv.get<State>("state");
    if (state?.phase === "finished") return;
    if (this.generation) {
      this.generation.abort();
      return;
    }
    if (state?.deviceId) await settle(this.env.DB, state.deviceId, requestId, state.phase === "queued" || state.imageOnly ? zeroUsage : undefined);
    this.loadSequence();
    await this.finish(state ?? { phase: "queued", requestId, expiresAt: Date.now() + preCancelLifetime }, {
      event: "error", data: gatewayError(requestId, "GENERATION_STOPPED", "已停止生成。"),
    });
  }

  private async recover() {
    const state = this.ctx.storage.kv.get<State>("state");
    if (!state || state.phase === "finished" || this.generation) return;
    const queued = state.phase === "queued";
    if (queued && Date.now() <= state.expiresAt - replyLifetime + queueLimitMs) return;
    await settle(this.env.DB, state.deviceId!, state.requestId, queued || state.imageOnly ? zeroUsage : undefined);
    this.loadSequence();
    const message = queued ? "生成任务未能及时启动，请重试。" : "服务端生成中断，已保留收到的内容。";
    await this.finish(state, { event: "error", data: gatewayError(state.requestId, "GENERATION_INTERRUPTED", message, true) });
  }

  async alarm() {
    const state = this.ctx.storage.kv.get<State>("state");
    if (!state) return;
    if (state.expiresAt <= Date.now()) {
      await this.ctx.storage.deleteAll();
      this.sequence = 0;
      this.finished = false;
      return;
    }
    if (state.phase === "finished") {
      await this.ctx.storage.setAlarm(state.expiresAt);
      return;
    }
    if (this.generation) {
      await this.ctx.storage.setAlarm(Date.now() + 30_000);
      return;
    }
    if (state.phase === "running" || Date.now() > state.expiresAt - replyLifetime + queueLimitMs) {
      return this.ctx.blockConcurrencyWhile(() => this.recover());
    }

    const encoded = Array.from(this.ctx.storage.kv.list<string>({ prefix: "in:" }), ([, chunk]) => chunk).join("");
    const input = JSON.parse(encoded) as ReplyInput;
    const controller = new AbortController();
    this.generation = controller;
    let delta: ChatEvent<"delta"> | undefined;
    let lastDelta = 0;
    let delayed: ReturnType<typeof setTimeout> | undefined;
    const flushDelta = () => {
      if (delayed !== undefined) clearTimeout(delayed);
      delayed = undefined;
      if (!delta) return;
      for (const frame of deltaFrames(delta)) this.append(frame);
      delta = undefined;
      lastDelta = Date.now();
    };
    try {
      await this.ctx.storage.transaction(async (txn) => {
        await txn.put("state", { ...state, phase: "running" });
        await txn.setAlarm(Date.now() + replyWatchdogMs);
      });
      this.ctx.storage.transactionSync(() => this.removeInput());
      await runReply(this.env, input, controller, (event, finalText) => {
        if (event.event === "delta") {
          if (delta && (delta.data.itemId !== event.data.itemId || delta.data.partIndex !== event.data.partIndex)) flushDelta();
          if (delta) delta.data.text += event.data.text;
          else delta = { ...event, data: { ...event.data } };
          if (Date.now() - lastDelta >= 75 || delta.data.text.length >= deltaChunkLength) flushDelta();
          else delayed ??= setTimeout(flushDelta, 75 - (Date.now() - lastDelta));
          return;
        }
        flushDelta();
        if (event.event === "done" || event.event === "error") return this.finish(state, event, finalText);
        this.publish(event);
      });
    } finally {
      if (delayed !== undefined) clearTimeout(delayed);
      this.generation = undefined;
    }
  }
}
