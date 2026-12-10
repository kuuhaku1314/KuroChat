export const realtimeSpeechUrl: string;
export function realtimeSpeechStream(socket: WebSocket, script: { text: string; voice: string }, signal: AbortSignal): ReadableStream<Uint8Array>;
