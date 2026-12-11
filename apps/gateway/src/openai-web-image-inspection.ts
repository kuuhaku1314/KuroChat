import type { Usage } from "@kuroneko/protocol";
import type { WebImage } from "@kuroneko/protocol/web-images";
import { isImageReadError, type UpstreamError } from "./openai-error.ts";
import { ProviderError } from "./provider.ts";
import { selectImages, type SelectedImage } from "./web-image-catalog.ts";

export function selectWebImages(args: string | undefined, images: WebImage[], limit: number, usage?: Usage): SelectedImage[] {
  let parsed;
  try { if (args && args.length <= 256) parsed = JSON.parse(args); }
  catch { /* Report the invalid selection below. */ }
  return selectImages(parsed, images, limit, usage);
}

type ImagePart = { type: "input_image"; image_url: string; detail: "high" | "low" };
type TextPart = { type: "input_text"; text: string };
export function imageInspectionOutput(callId: string, images: SelectedImage[], thumbnails = new Set<number>()) {
  const output: (TextPart | ImagePart)[] = [];
  for (const { number, image } of images) {
    const preview = thumbnails.has(number);
    const url = preview ? image.thumbnailUrl : image.imageUrl;
    if (!url || (preview && url === image.imageUrl)) {
      output.push({ type: "input_text", text: "Image " + number + " could not be loaded. Its pixels are unavailable." });
      continue;
    }
    output.push({ type: "input_text", text: "Web image " + number + (preview ? ", lower-resolution thumbnail:" : ", original:") },
      { type: "input_image", image_url: url, detail: preview ? "low" : "high" });
  }
  return { type: "function_call_output", call_id: callId, output };
}

export type ImageInspection = { callId: string; selected: SelectedImage[]; inputIndex: number; retried: boolean };
function failedImageNumbers(error: UpstreamError | undefined, { selected, inputIndex, retried }: ImageInspection) {
  if (!isImageReadError(error)) return;
  const message = typeof error?.message === "string" ? error.message : "";
  const param = typeof error?.param === "string" ? error.param : "";
  const path = /input\[(\d+)\](?:\.output\[(\d+)\])?/.exec(param);
  if (path) {
    if (Number(path[1]) !== inputIndex) return;
    if (!retried && path[2] !== undefined) {
      const index = Number(path[2]);
      if (index % 2 !== 1 || !selected[(index - 1) / 2]) return;
      return new Set([selected[(index - 1) / 2].number]);
    }
  }
  const matching = selected.filter(({ image }) => message.includes(image.imageUrl) || (image.thumbnailUrl && message.includes(image.thumbnailUrl)));
  return new Set((matching.length ? matching : selected).map(({ number }) => number));
}

export function thumbnailRetry(error: UpstreamError | undefined, inspection: ImageInspection, allowRetry: boolean, usage?: Usage) {
  const failed = failedImageNumbers(error, inspection);
  if (!failed) return;
  if (allowRetry && !inspection.retried && inspection.selected.some(({ number, image }) =>
    failed.has(number) && image.thumbnailUrl && image.thumbnailUrl !== image.imageUrl)) {
    inspection.retried = true;
    return imageInspectionOutput(inspection.callId, inspection.selected, failed);
  }
  throw new ProviderError("WEB_IMAGE_UNAVAILABLE", "未能读取所选网页图片，请打开来源查看，或上传原图。", true, usage);
}
