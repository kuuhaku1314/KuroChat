export function readEvents(
  stream: ReadableStream<Uint8Array>,
  onActivity?: () => void,
  maxEventChars?: number,
): AsyncGenerator<{ event: string; data: string }, void, void>;
