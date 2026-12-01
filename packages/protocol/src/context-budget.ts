export const defaultTextContextUnits = 12 * 1024;
export const attachmentContextUnits = 24_000;
export const messageContextUnits = 16;
export const maxChatMessages = Math.floor(defaultTextContextUnits / messageContextUnits);
export const maxTextPartLength = 16_384;
export const maxCustomInstructionsLength = 1_000;

const encoder = new TextEncoder();

export function customInstructionsContextUnits(value?: string) {
  const text = value?.trim();
  return text ? encoder.encode(text).byteLength + messageContextUnits : 0;
}

// Text uses UTF-8 byte length as a conservative estimate. Search is reserved separately.
export function textContextLimit(modelLimit: number, attachmentUnits = 0) {
  return Math.min(modelLimit, attachmentContextUnits - attachmentUnits);
}
