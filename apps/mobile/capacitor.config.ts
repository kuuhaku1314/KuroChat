import type { CapacitorConfig } from "@capacitor/cli";
import { readGatewayOrigin } from "./gateway-config.mjs";

const local = process.env.KURONEKO_ANDROID_LOCAL === "1";
const gatewayOrigin = local ? undefined : readGatewayOrigin();
const config: CapacitorConfig = {
  appId: "party.kuroneko.chat",
  appName: "KuroChat",
  webDir: "dist",
  server: { androidScheme: "https" },
  android: { allowMixedContent: local, loggingBehavior: "none" },
  plugins: {
    CapacitorHttp: { enabled: false },
    ...(gatewayOrigin ? { KuroChatUpdater: { gatewayOrigin } } : {}),
    SystemBars: { insetsHandling: "native", initialViewportFitValueHint: "cover" },
  },
};

export default config;
