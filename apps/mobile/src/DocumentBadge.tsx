import { FileCode2, FileText } from "lucide-react";
import { documentTypes } from "@kuroneko/protocol/documents";
import { formatFileSize } from "./copy";
import type { ChatDocument } from "./documents";

export function DocumentBadge({ document }: { document: ChatDocument }) {
  const ext = documentTypes[document.mimeType].toUpperCase();
  const Icon = document.mimeType === "text/markdown" ? FileCode2 : FileText;
  return (
    <span className="document-badge">
      <span className={`document-icon doc-${documentTypes[document.mimeType]}`} aria-hidden="true">
        <Icon size={18} strokeWidth={1.9} />
      </span>
      <span className="document-label">
        <strong>{document.name}</strong>
        <small>{ext} · {formatFileSize(document.size)}</small>
      </span>
    </span>
  );
}
