import { ImageOff, LoaderCircle } from "lucide-react";
import type { CSSProperties } from "react";
import { useEffect, useRef, useState } from "react";
import { imageFiles } from "./images";
import type { ChatImage } from "./images";
import { nativeFiles } from "./private-files";
import { storage } from "./storage";

export function ImagePreview({ image, jpeg, onLongPress }: {
  image: ChatImage;
  jpeg?: Blob;
  onLongPress?(): void;
}) {
  const [url, setUrl] = useState("");
  const [failed, setFailed] = useState(false);
  const press = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number } | null>(null);
  const held = useRef(false);

  function cancelPress() {
    if (press.current) clearTimeout(press.current.timer);
    press.current = null;
  }

  useEffect(() => cancelPress, []);

  useEffect(() => {
    let active = true;
    let objectUrl = "";
    setUrl("");
    setFailed(false);
    async function load() {
      const source = jpeg ? URL.createObjectURL(jpeg) : await imageFiles.preview(image.id);
      if (source.startsWith("blob:")) objectUrl = source;
      if (active) {
        setUrl(source);
      } else if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    }
    void load().catch(() => { if (active) setFailed(true); });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [image.id, jpeg]);

  if (failed) return <span className="image-unavailable"><ImageOff size={18} strokeWidth={1.8} />图片暂无法显示</span>;
  if (!url) return <span className="image-unavailable" aria-label="正在加载图片"><LoaderCircle size={18} className="spin" /></span>;
  return <img src={url} alt={image.name} onError={() => setFailed(true)} draggable={false}
    className={onLongPress ? "pressable-image" : undefined}
    onPointerDown={(event) => {
      cancelPress();
      held.current = false;
      if (!onLongPress || event.pointerType === "mouse" || !event.isPrimary) return;
      const timer = setTimeout(() => {
        press.current = null;
        held.current = true;
        onLongPress();
      }, 500);
      press.current = { timer, x: event.clientX, y: event.clientY };
    }}
    onPointerMove={(event) => {
      if (press.current && Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 12) cancelPress();
    }}
    onPointerUp={cancelPress} onPointerCancel={cancelPress} onPointerLeave={cancelPress}
    onContextMenu={(event) => { if (press.current || held.current) event.preventDefault(); }}
    onClickCapture={(event) => {
      if (held.current && event.detail !== 0) {
        held.current = false;
        event.preventDefault();
        event.stopPropagation();
      }
    }}
  />;
}

export function useImageSave(image: ChatImage, generated: boolean) {
  const running = useRef(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  async function download() {
    if (running.current) return;
    running.current = true;
    setSaving(true);
    setNotice("");
    setError("");
    const mimeType = generated ? "image/jpeg" : image.mimeType;
    const extension = mimeType === "image/png" ? "png" : mimeType === "image/webp" ? "webp" : "jpg";
    const baseName = image.name.replace(/\.[^.]+$/, "").replace(/[\\/]/g, "-").trim() || "KuroChat";
    const name = baseName + "." + extension;

    try {
      if (nativeFiles) {
        const result = await storage.saveImage({ id: image.id, name, mimeType, original: !generated });
        if (!result.cancelled) setNotice("已保存");
      } else {
        const blob = await imageFiles.exportBlob(image, !generated);
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = name;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        setNotice("已开始下载");
      }
    } catch {
      setError("无法保存这张图片，请检查文件和存储空间。");
    } finally {
      running.current = false;
      setSaving(false);
    }
  }

  return { download, saving, notice, error };
}

export function MessageImage({ image, generated = false, open }: {
  image: ChatImage;
  generated?: boolean;
  open(): void;
}) {
  const { download, saving, notice, error } = useImageSave(image, generated);
  const ratio = image.dimensions && image.dimensions.width / image.dimensions.height;
  const sized = generated && ratio && Number.isFinite(ratio) && ratio > 0;
  return <>
    <button className={sized ? "message-image generated-image sized-image" : generated ? "message-image generated-image" : "message-image"} type="button"
      style={sized ? { "--image-ratio": ratio } as CSSProperties : undefined}
      aria-label={generated ? "点击放大查看生成的图片" : "查看大图 " + image.name}
      onClick={open}>
      <ImagePreview image={image} onLongPress={download} />
    </button>
    {(saving || notice) && <small className="quiet" role="status">{saving ? "正在保存…" : notice}</small>}
    {error && <small className="artifact-error" role="alert">{error}</small>}
  </>;
}

export function DrawingPreview({ frame }: { frame: Blob }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    const source = URL.createObjectURL(frame);
    setUrl(source);
    return () => URL.revokeObjectURL(source);
  }, [frame]);
  return url ? <div className="message-image generated-image drawing-preview">
    <img src={url} alt="生成中的图片预览" draggable={false} />
    <span aria-hidden="true">预览</span>
  </div> : null;
}
