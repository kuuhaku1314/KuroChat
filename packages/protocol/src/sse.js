export async function* readEvents(stream, onActivity, maxEventChars = 65_536) {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const fragments = [];
  let fragmentLength = 0;
  let event = "";
  let data = [];
  let dataLength = 0;
  let skipLineFeed = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (value?.byteLength) onActivity?.();
      let chunk;
      try { chunk = decoder.decode(value, { stream: !done }); }
      catch {
        throw Object.assign(new Error("回复流包含无法解析的 UTF-8 数据。"), { code: "INVALID_SSE_ENCODING" });
      }
      if (chunk.length && skipLineFeed) {
        if (chunk.startsWith("\n")) chunk = chunk.slice(1);
        skipLineFeed = false;
      }

      let match;
      const separators = /\r\n|\r|\n/g;
      let start = 0;
      while ((match = separators.exec(chunk)) !== null) {
        let line = chunk.slice(start, match.index);
        start = separators.lastIndex;
        skipLineFeed = match[0] === "\r" && start === chunk.length;
        if (fragmentLength + line.length > maxEventChars) throw new Error("SSE 单行超过大小限制。");
        if (fragmentLength) {
          fragments.push(line);
          line = fragments.join("");
          fragments.length = 0;
          fragmentLength = 0;
        }
        if (line === "") {
          if (data.length) yield { event: event || "message", data: data.join("\n") };
          event = "";
          data = [];
          dataLength = 0;
          continue;
        }
        if (line.startsWith(":")) continue;

        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? "" : line.slice(colon + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "event") event = value;
        if (field === "data") {
          dataLength += value.length + Number(data.length > 0);
          if (dataLength > maxEventChars) throw new Error("SSE 事件超过大小限制。");
          data.push(value);
        }
      }

      if (start < chunk.length) {
        fragmentLength += chunk.length - start;
        if (fragmentLength > maxEventChars) throw new Error("SSE 单行超过大小限制。");
        fragments.push(chunk.slice(start));
      }
      if (done) return;
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
