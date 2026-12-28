export const artifactTypes = {
  md: "text/markdown", txt: "text/plain", csv: "text/csv", json: "application/json",
  pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
} as const;
export const artifactIdPattern = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const maxArtifactBytes = 4 * 1024 * 1024;
export const maxArtifactsPerReply = 3;
export const maxArtifactReferences = 4;
export const artifactLifetimeMs = 7 * 86_400_000;

export type ArtifactMime = typeof artifactTypes[keyof typeof artifactTypes];
export type Artifact = { id: string; name: string; mimeType: ArtifactMime; size: number; expiresAt: number };

export const containerFileName = /^cfile_[\da-z_-]+\.[a-z0-9]+$/i;

export function validArtifactName(name: unknown): name is string {
  return typeof name === "string" && name.length <= 120 && name.lastIndexOf(".") > 0 &&
    Boolean(name.slice(0, name.lastIndexOf(".")).trim()) &&
    !/[\\/\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}\p{Cs}]/u.test(name);
}

export function exportName(name: string, number?: number) {
  if (!containerFileName.test(name)) return name;
  const description = artifactMime(name)?.startsWith("image/") ? "导出图片" : "导出文件";
  return description + (number ? " " + number : "") + name.slice(name.lastIndexOf("."));
}

export function artifactMime(name: string): ArtifactMime | undefined {
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : undefined;
  if (extension && Object.hasOwn(artifactTypes, extension)) {
    return artifactTypes[extension as keyof typeof artifactTypes];
  }
}

export function readArtifacts(value: unknown): Artifact[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, maxArtifactsPerReply).flatMap((item) => {
    if (typeof item?.id !== "string" || !artifactIdPattern.test(item.id) || !validArtifactName(item.name) ||
        !Number.isSafeInteger(item.expiresAt) || item.expiresAt < 1 ||
        !Number.isSafeInteger(item.size) || item.size < 1 || item.size > maxArtifactBytes) return [];
    const mimeType = artifactMime(item.name);
    if (!mimeType || item.mimeType !== mimeType) return [];
    return [{ id: item.id, name: item.name, mimeType, size: item.size, expiresAt: item.expiresAt }];
  });
}
