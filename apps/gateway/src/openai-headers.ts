export function openAIHeaders(apiKey: string, options: {
  contentType?: string;
  contentLength?: number;
  accept?: string;
} = {}) {
  // Only include headers supplied by the provider adapter.
  const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` };
  if (options.contentType !== undefined) headers["Content-Type"] = options.contentType;
  if (options.contentLength !== undefined) headers["Content-Length"] = String(options.contentLength);
  if (options.accept !== undefined) headers.Accept = options.accept;
  return headers;
}
