import { Image as ImageIcon } from "lucide-react";
import { useId, useState } from "react";
import type { CSSProperties } from "react";
import { readWebImages } from "@kuroneko/protocol/web-images";
import type { WebImage } from "@kuroneko/protocol/web-images";
import { ExternalLink } from "./ExternalLink.tsx";

export function WebImageCard({ image, expanded, position }: { image: WebImage; expanded: boolean; position?: number }) {
  const [preview, setPreview] = useState<string | null>(image.thumbnailUrl ?? image.imageUrl);
  const [ratio, setRatio] = useState<number>();
  const source = new URL(image.sourceUrl).hostname;
  const label = [position && `图 ${position}`, image.caption].filter(Boolean).join(" · ");
  return <li className="web-image-card" style={ratio ? { "--web-image-ratio": ratio } as CSSProperties : undefined}>
    {expanded && <ExternalLink href={image.imageUrl} className="web-image-preview" title="打开原图">
      {!preview
        ? <span className="web-image-unavailable">预览未能载入，打开原图 ↗</span>
        : <img src={preview} alt={image.caption || "搜索结果图片"}
          loading="lazy" decoding="async" referrerPolicy="no-referrer"
          onLoad={({ currentTarget: img }) => { if (img.naturalHeight) setRatio(img.naturalWidth / img.naturalHeight); }}
          onError={() => setPreview(preview === image.imageUrl ? null : image.imageUrl)} />}
    </ExternalLink>}
    <ExternalLink href={image.sourceUrl} className="web-image-source" title="打开来源网页">
      {label && <strong>{label}</strong>}
      <span>来源 · {source} ↗</span>
    </ExternalLink>
  </li>;
}

export function WebImageResults({ images }: { images: WebImage[] }) {
  const [expanded, setExpanded] = useState(true);
  const listId = useId();
  const results = readWebImages(images);
  if (!results.length) return null;
  return <section className="web-images" aria-label="图片搜索结果">
    <ul id={listId} className={expanded ? "web-image-list expanded" : "web-image-list"}>
      {results.map((image, index) => <WebImageCard key={image.imageUrl + " " + (image.thumbnailUrl ?? "")}
        image={image} expanded={expanded} position={results.length > 1 ? index + 1 : undefined} />)}
    </ul>
    <button className="web-images-toggle" type="button" aria-expanded={expanded} aria-controls={listId}
      onClick={() => setExpanded(!expanded)}>
      <ImageIcon size={16} aria-hidden="true" />{expanded ? "收起图片" : "显示图片"}（{results.length}）
    </button>
  </section>;
}
