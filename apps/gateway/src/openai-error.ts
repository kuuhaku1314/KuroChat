export type UpstreamError = { code?: unknown; param?: unknown; message?: unknown };

export async function readUpstreamError(response: Response): Promise<UpstreamError | undefined> {
  const reader = response.body?.getReader();
  if (reader) {
    try {
      const decoder = new TextDecoder();
      let body = "";
      let size = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          return JSON.parse(body + decoder.decode())?.error;
        }
        size += value.byteLength;
        if (size > 8_192) break;
        body += decoder.decode(value, { stream: true });
      }
    } catch {
      // The HTTP status remains available when the diagnostic is missing or malformed.
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
}

export function isImageReadError(error: UpstreamError | undefined) {
  const code = typeof error?.code === "string" ? error.code : "";
  const message = typeof error?.message === "string" ? error.message : "";
  return /^(invalid_image(?:_url|_format)?|image_(?:parse_error|not_found|too_large|too_small)|failed_to_download_image|image_download_failed|image_file_not_found|image_file_too_large|unsupported_image_media_type)$/.test(code) ||
    /(?:failed|unable|could not|timed out|timeout|error) (?:(?:to |while )?)(?:download|fetch|load)(?:ing)? (?:the |an? )?(?:remote )?(?:image|https:\/\/)/i.test(message);
}
