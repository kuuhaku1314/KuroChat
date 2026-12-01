import type { DocumentMime } from "@kuroneko/protocol/documents";
import { ProviderError } from "./provider.ts";

const pdfMagic = [37, 80, 68, 70, 45];

export const invalidDocument = () => new ProviderError("INVALID_DOCUMENT", "请选择有效的 PDF 或 UTF-8 文本文件。");

export function documentValidator(mimeType: DocumentMime, size: number) {
  const decoder = mimeType === "application/pdf" ? undefined : new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let received = 0;
  return {
    append(value: Uint8Array) {
      if (received + value.length > size) throw invalidDocument();
      if (decoder) {
        try { decoder.decode(value, { stream: true }); }
        catch { throw invalidDocument(); }
        if (value.includes(0)) throw invalidDocument();
      } else {
        for (let index = 0; index < value.length && received + index < pdfMagic.length; index++) {
          if (value[index] !== pdfMagic[received + index]) throw invalidDocument();
        }
      }
      received += value.length;
    },
    finish() {
      if (received !== size || (!decoder && received < pdfMagic.length)) throw invalidDocument();
      try { decoder?.decode(); }
      catch { throw invalidDocument(); }
    },
  };
}
