import { Capacitor } from "@capacitor/core";
import { Directory, Filesystem } from "@capacitor/filesystem";

export const nativeFiles = Capacitor.isNativePlatform();
export const filesDirectory = Directory.Data;
const chunkBytes = 384 * 1024;

export function blobBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const data = reader.result;
      if (typeof data !== "string" || !data.includes(",")) reject(new Error("无法编码文件。"));
      else resolve(data.slice(data.indexOf(",") + 1));
    };
    reader.onerror = () => reject(new Error("无法读取文件。"));
    reader.readAsDataURL(blob);
  });
}

export async function writePrivateFile(path: string, blob: Blob) {
  const directory = filesDirectory;
  if (!nativeFiles) {
    await Filesystem.writeFile({ path, directory, data: blob, recursive: true });
    return;
  }
  await Filesystem.writeFile({ path, directory, data: await blobBase64(blob.slice(0, chunkBytes)), recursive: true });
  for (let offset = chunkBytes; offset < blob.size; offset += chunkBytes) {
    await Filesystem.appendFile({ path, directory, data: await blobBase64(blob.slice(offset, offset + chunkBytes)) });
  }
}
