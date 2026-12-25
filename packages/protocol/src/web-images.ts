import { z } from "zod";
import { imageAspects, imageQualities, maxImagePromptLength, type ImageOptions } from "./images.ts";

export type WebImage = { imageUrl: string; sourceUrl: string; thumbnailUrl?: string; caption?: string };
export type WebImageEditRecipe = { image: WebImage; prompt: string; options?: ImageOptions };
export const maxWebImages = 3;

export const webImageReferenceSchema = z.strictObject({
  imageUrl: z.string().min(1).max(4096),
  sourceUrl: z.string().min(1).max(4096),
  thumbnailUrl: z.string().min(1).max(4096).optional(),
  caption: z.string().max(240).optional(),
});

function imageLink(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 4096 || !/^https:\/\//i.test(value)) return;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.href.length > 4096) return;
    // Accept DNS hostnames only. A search result should never open a literal IP or a local network name.
    if (!host.includes(".") || !/\.[a-z][a-z0-9-]*$/.test(host) || /\.(?:localhost|local|internal|lan|home|arpa)$/.test(host)) return;
    return url.href;
  } catch { return; }
}

export function readWebImages(value: unknown): WebImage[] {
  if (!Array.isArray(value)) return [];
  const results: WebImage[] = [];
  for (const item of value) {
    const imageUrl = imageLink(item?.imageUrl);
    const sourceUrl = imageLink(item?.sourceUrl);
    if (!imageUrl || !sourceUrl || results.some(image => image.imageUrl === imageUrl)) continue;
    const thumbnailUrl = imageLink(item.thumbnailUrl);
    const caption = typeof item.caption === "string" ? item.caption.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 240) : "";
    results.push({ imageUrl, sourceUrl, ...(thumbnailUrl ? { thumbnailUrl } : {}), ...(caption ? { caption } : {}) });
    if (results.length === maxWebImages) break;
  }
  return results;
}

export const webImageEditSchema = z.strictObject({
  image: webImageReferenceSchema, prompt: z.string().trim().min(1).max(maxImagePromptLength),
  options: z.strictObject({ aspect: z.enum(imageAspects), quality: z.enum(imageQualities) }).optional(),
}).transform(({ image, prompt, options }, ctx): WebImageEditRecipe => {
  const [original] = readWebImages([image]);
  if (!original || (image.thumbnailUrl && !original.thumbnailUrl)) {
    ctx.addIssue({ code: "custom", message: "网页原图引用无效。" });
    return z.NEVER;
  }
  return { image: original, prompt, ...(options ? { options } : {}) };
});

export function readWebImageEdit(value: unknown): WebImageEditRecipe | undefined {
  return webImageEditSchema.safeParse(value).data;
}
