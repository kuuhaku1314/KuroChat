import { defineConfig } from "vite";
import { readFileSync } from "node:fs";
import { readGatewayOrigin } from "./gateway-config.mjs";

export default defineConfig(({ command, mode }) => {
  const local = mode === "android-local";
  if (command === "build" && local !== (process.env.KURONEKO_ANDROID_LOCAL === "1")) {
    throw new Error("Android 调试模式与构建配置不一致。请清除 KURONEKO_ANDROID_LOCAL，使用 npm run android:debug 构建调试版。");
  }
  const endpoint = command === "serve" ? "" : local ? "http://127.0.0.1:8788" : readGatewayOrigin() ?? "";
  return {
    base: "./",
    build: { target: ["chrome83"], license: { fileName: "THIRD_PARTY_NOTICES.txt" } },
    define: {
      __GATEWAY__: JSON.stringify(endpoint),
      __KUROCHAT_LOCAL__: JSON.stringify(command === "serve" || local),
    },
    server: {
      proxy: { "/v1": "http://127.0.0.1:8788" },
      watch: { ignored: ["**/android/**"] },
    },
    plugins: [{
      name: "kurochat-app-assets",
      generateBundle() {
        this.emitFile({ type: "asset", fileName: "licenses/KuroChat.txt",
          source: readFileSync(new URL("../../LICENSE", import.meta.url), "utf8") });
      },
      transformIndexHtml(html) {
        const marker = "<!-- content-security-policy -->";
        if (!html.includes(marker) || html.indexOf(marker) !== html.lastIndexOf(marker)) {
          throw new Error("index.html 应包含唯一的内容安全策略占位符。");
        }
        const connect = endpoint ? " " + endpoint : "";
        const csp = `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self'${connect}; object-src 'none'; base-uri 'none'; form-action 'none'`;
        return html.replace(marker,
          command === "serve" ? "" : `<meta http-equiv="Content-Security-Policy" content="${csp}">`);
      },
    }],
  };
});
