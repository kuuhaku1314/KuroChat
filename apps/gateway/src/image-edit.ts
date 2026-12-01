import type { ChatRequest } from "@kuroneko/protocol";
import type { InlineImage } from "@kuroneko/protocol/images";

export const editImageFunction = {
  name: "edit_image",
  description: "Edit the supplied reference image only if the user requests a change to that image. The reference is the current attachment or the latest earlier image in this chat. If the user means a different image, ask them to select it. Preserve the parts they did not ask to change.",
  parametersJsonSchema: {
    type: "object", properties: { prompt: { type: "string", description: "Describe the changes and what to preserve in the source image." } },
    required: ["prompt"], additionalProperties: false,
  },
} as const;

export function editingSource(request: ChatRequest): InlineImage | undefined {
  if (typeof request.editSource !== "number") return request.editSource;
  return request.messages[request.editSource]?.parts.find((part) => part.type === "inlineImage");
}
