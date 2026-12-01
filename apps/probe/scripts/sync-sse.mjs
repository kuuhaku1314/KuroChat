import { copyFile } from "node:fs/promises";

await copyFile(
  new URL(import.meta.resolve("@kuroneko/protocol/sse")),
  new URL("../public/sse.js", import.meta.url),
);
