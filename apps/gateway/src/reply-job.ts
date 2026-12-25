import { DurableObject } from "cloudflare:workers";
import type { ChatEvent } from "@kuroneko/protocol";
import { generationLimitMs, replyEvent, reserveReply, runReply } from "./chat.ts";
import type { ReplyInput } from "./chat.ts";
import { gatewayError } from "./context.ts";
import type { GatewayEnv } from "./context.ts";
import { settle } from "./repository.ts";

const replyLifetime = 7 * 86_400_000;
const inputChunkLength = 32_768;
const deltaChunkLength = 8_192;
const encoder = new TextEncoder();
const heartbeat = encoder.encode(": keep-alive\n\n");
const zeroUsage = { inputTokens: 0, outputTokens: 0 };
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
  private clients = new Set<ReadableStreamDefaultController<Uint8Array>>();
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
    const state = this.ctx.storage.kv.get<State>("state");
    if (!state || state.expiresAt <= Date.now()) {
      return Response.json(gatewayError(requestId, "REPLY_UNAVAILABLE", "服务端的暂存回复已过期或不存在。"), { status: 404 });
    }
    if (request.method === "POST" && state.requestDigest && state.requestDigest !== digest) {
      return Response.json(gatewayError(requestId, "REQUEST_ID_CONFLICT", "请求编号已用于其他消息，请重新发送。"), { status: 409 });
    }
    return this.follow(state.phase === "finished");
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

  private follow(finished: boolean) {
    let client: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        client = controller;
        for (const [, frame] of this.ctx.storage.kv.list<string>({ prefix: "out:" })) controller.enqueue(encoder.encode(frame));
        if (finished) controller.close();
        else {
          this.clients.add(controller);
          this.pulse ??= setInterval(() => this.broadcast(heartbeat), 15_000);
        }
      },
      cancel: () => this.removeClient(client),
    });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform" } });
  }

  private removeClient(client: ReadableStreamDefaultController<Uint8Array>) {
    this.clients.delete(client);
    if (this.clients.size) return;
    if (this.pulse !== undefined) clearInterval(this.pulse);
    this.pulse = undefined;
  }

  private broadcast(frame: Uint8Array) {
    for (const client of this.clients) {
      try { client.enqueue(frame); }
      catch { this.removeClient(client); }
    }
  }

  private append(event: ChatEvent) {
    const frame = replyEvent(event);
    // Previews are replaceable, and a late subscriber may arrive midway through a frame.
    // Only persist the final image and its position in the conversation.
    if (event.event === "image_preview") {
      this.broadcast(encoder.encode(frame));
      return;
    }
    this.ctx.storage.kv.put(chunkKey("out:", this.sequence++), frame);
    if (event.event === "image_ready") this.ctx.storage.kv.put("delivered", event.data);
    this.broadcast(encoder.encode(frame));
  }

  private removeInput() {
    for (const [key] of this.ctx.storage.kv.list({ prefix: "in:" })) this.ctx.storage.kv.delete(key);
  }

  private async finish(state: State, event: ChatEvent<"done" | "error">) {
    // A worker restart during the optional visual review must not turn the
    // delivered image into a failed drawing that asks the user to pay again.
    if (event.event === "error") {
      const delivered = this.ctx.storage.kv.get<ChatEvent<"image_ready">["data"]>("delivered");
      if (delivered) event = { event: "done", data: { finishReason: "stop", followupIncomplete: true,
        imageBytes: delivered.imageBytes, webImageEdit: delivered.webImageEdit } };
    }
    const frame = replyEvent(event);
    const expiresAt = state.deviceId ? Date.now() + replyLifetime : state.expiresAt;
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.kv.put(chunkKey("out:", this.sequence++), frame);
      this.ctx.storage.kv.put("state", { ...state, phase: "finished", expiresAt });
      this.ctx.storage.kv.delete("delivered");
      this.removeInput();
    });
    this.broadcast(encoder.encode(frame));
    for (const client of this.clients) {
      try { client.close(); }
      catch { /* The HTTP subscriber may have disconnected. */ }
      finally { this.removeClient(client); }
    }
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
    this.sequence = Array.from(this.ctx.storage.kv.list({ prefix: "out:" })).length;
    await this.finish(state ?? { phase: "queued", requestId, expiresAt: Date.now() + 180_000 }, {
      event: "error", data: gatewayError(requestId, "GENERATION_STOPPED", "已停止生成。"),
    });
  }

  async alarm() {
    const state = this.ctx.storage.kv.get<State>("state");
    if (!state) return;
    if (state.expiresAt <= Date.now()) {
      await this.ctx.storage.deleteAll();
      return;
    }
    if (state.phase === "finished") {
      await this.ctx.storage.setAlarm(state.expiresAt);
      return;
    }
    if (this.generation) return;
    if (state.phase === "running") {
      // A restart can interrupt an in-flight model call. Keep its journal without sending another paid request.
      await settle(this.env.DB, state.deviceId!, state.requestId, state.imageOnly ? zeroUsage : undefined);
      this.sequence = Array.from(this.ctx.storage.kv.list({ prefix: "out:" })).length;
      await this.finish(state, { event: "error", data: gatewayError(state.requestId, "GENERATION_INTERRUPTED", "服务端生成中断，已保留收到的内容。", true) });
      return;
    }
    // Preserve the quota lease if alarm delivery is delayed past the start window.
    if (Date.now() > state.expiresAt - replyLifetime + 20_000) {
      await settle(this.env.DB, state.deviceId!, state.requestId, zeroUsage);
      await this.finish(state, { event: "error", data: gatewayError(state.requestId, "GENERATION_INTERRUPTED", "生成任务未能及时启动，请重试。", true) });
      return;
    }

    const encoded = Array.from(this.ctx.storage.kv.list<string>({ prefix: "in:" }), ([, chunk]) => chunk).join("");
    const input = JSON.parse(encoded) as ReplyInput;
    const controller = new AbortController();
    this.generation = controller;
    let delta: ChatEvent<"delta"> | undefined;
    let lastDelta = 0;
    const flushDelta = () => {
      if (!delta) return;
      // Some providers deliver the entire answer in one event. Bound each
      // journal entry and keep both halves of a supplementary character together.
      const { text } = delta.data;
      for (let start = 0; start < text.length;) {
        let end = Math.min(text.length, start + deltaChunkLength);
        if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
        this.append({ ...delta, data: { ...delta.data, text: text.slice(start, end) } });
        start = end;
      }
      delta = undefined;
      lastDelta = Date.now();
    };
    try {
      await this.ctx.storage.transaction(async (txn) => {
        await txn.put("state", { ...state, phase: "running" });
        await txn.setAlarm(Date.now() + generationLimitMs + 15_000);
      });
      this.removeInput();
      await runReply(this.env, input, controller, (event) => {
        if (event.event === "delta") {
          if (delta && (delta.data.itemId !== event.data.itemId || delta.data.partIndex !== event.data.partIndex)) flushDelta();
          if (delta) delta.data.text += event.data.text;
          else delta = { ...event, data: { ...event.data } };
          if (Date.now() - lastDelta >= 75 || delta.data.text.length >= deltaChunkLength) flushDelta();
          return;
        }
        flushDelta();
        if (event.event === "done" || event.event === "error") return this.finish(state, event);
        this.append(event);
      });
    } finally {
      this.generation = undefined;
    }
  }
}
