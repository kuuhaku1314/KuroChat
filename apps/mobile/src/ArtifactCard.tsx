import { Filesystem } from "@capacitor/filesystem";
import { Download, FileImage, FileText } from "lucide-react";
import { useRef, useState } from "react";
import { exportName, type Artifact } from "@kuroneko/protocol/artifacts";
import { fetchArtifact } from "./api";
import { createId } from "./chat-model";
import { formatFileSize } from "./copy";
import { filesDirectory, nativeFiles, writePrivateFile } from "./private-files";
import { storage } from "./storage";
import { errorText } from "./use-chat";

export function ArtifactCard({ artifact, token }: { artifact: Artifact; token: string | null }) {
  const running = useRef(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const expired = artifact.expiresAt <= Date.now();
  const ext = artifact.name.slice(artifact.name.lastIndexOf(".") + 1);
  const image = artifact.mimeType.startsWith("image/");
  const Icon = image ? FileImage : FileText;
  const name = exportName(artifact.name);

  async function download() {
    if (!token || running.current) return;
    running.current = true;
    setSaving(true);
    setNotice("");
    setError("");
    try {
      const blob = await fetchArtifact(artifact, token);
      if (nativeFiles) {
        const id = createId();
        const path = "chat-exports/" + id;
        try {
          await writePrivateFile(path, blob);
          const { cancelled } = await storage.saveArtifact({ id, name, mimeType: artifact.mimeType });
          if (!cancelled) setNotice("已保存");
        } finally {
          await Filesystem.deleteFile({ path, directory: filesDirectory }).catch(() => undefined);
        }
      } else {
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
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      running.current = false;
      setSaving(false);
    }
  }

  return <div className="artifact">
    <button type="button" className="artifact-card" onClick={() => void download()} disabled={saving || expired || !token}
      aria-label={`保存文件 ${name}`}>
      <Icon size={20} aria-hidden="true" />
      <span className="artifact-name">
        <strong>{name}</strong>
        <small>{ext.toUpperCase()} · {expired ? "已过期" : saving ? "正在下载…" : notice || formatFileSize(artifact.size)}</small>
      </span>
      <Download size={17} aria-hidden="true" />
    </button>
    {error && <small role="alert" className="artifact-error">{error}</small>}
  </div>;
}
