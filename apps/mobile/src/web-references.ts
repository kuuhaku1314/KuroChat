import { readCitations, type Citation } from "@kuroneko/protocol/citations";
import { readWebImageEdit, readWebImages, type WebImage, type WebImageEditRecipe } from "@kuroneko/protocol/web-images";

// Keep edit provenance separate from the search results displayed as cards.
export function encodeWebReferences(citations?: Citation[], images?: WebImage[], webImageEdit?: WebImageEditRecipe | null) {
  const references = [...(citations ?? []), ...(images ?? []), ...(webImageEdit === undefined ? [] : [{ webImageEdit }])];
  return references.length ? JSON.stringify(references) : null;
}

export function decodeWebReferences(json: string | null) {
  if (!json) return {};
  try {
    const entries: unknown = JSON.parse(json);
    if (!Array.isArray(entries)) return {};
    const references: unknown[] = [];
    let editMarkers = 0;
    let saved: unknown;
    for (const entry of entries) {
      if (entry && typeof entry === "object" && Object.hasOwn(entry, "webImageEdit")) {
        editMarkers++;
        saved = entry.webImageEdit;
      } else references.push(entry);
    }
    const citations = readCitations(references);
    const webImages = readWebImages(references);
    const webImageEdit = editMarkers !== 1 ? undefined : saved === null ? null : readWebImageEdit(saved);
    return {
      ...(citations.length ? { citations } : {}),
      ...(webImages.length ? { webImages } : {}),
      ...(webImageEdit === undefined ? {} : { webImageEdit }),
    };
  } catch { return {}; }
}
