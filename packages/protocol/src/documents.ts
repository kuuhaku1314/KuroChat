export const documentTypes = {
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/csv": "csv",
  "text/markdown": "md",
} as const;

export type DocumentMime = keyof typeof documentTypes;
export const maxDocumentMiB = 4;
export const maxDocumentBytes = maxDocumentMiB * 1024 * 1024;
export const maxDocumentTokens = 12_000;
export const maxDocumentsPerDevice = 12;
export const documentRefPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export type DocumentPart = { type: "document"; attachmentId: string };

export function isDocumentMime(value: string): value is DocumentMime {
  return Object.prototype.hasOwnProperty.call(documentTypes, value);
}
