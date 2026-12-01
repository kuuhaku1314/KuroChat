import { androidReleaseSchema, apkHashPattern, apkMime } from "@kuroneko/protocol/android-release";
import type { GatewayContext } from "./context.ts";
import { fail } from "./context.ts";

function releaseUnavailable(c: GatewayContext) {
  return fail(c, 503, "UPDATE_UNAVAILABLE", "更新暂时不可用，请稍后重试。", true);
}

function unknownVersion(c: GatewayContext) {
  return fail(c, 404, "UPDATE_UNAVAILABLE", "无法下载此版本，请重新检查更新。");
}

export async function androidUpdate(c: GatewayContext) {
  const sha256 = c.req.param("sha256");
  if (sha256 !== undefined && !apkHashPattern.test(sha256)) return unknownVersion(c);
  const bucket = c.env.APP_RELEASES;
  if (!bucket) return releaseUnavailable(c);
  const manifest = await bucket.get("android/latest.json");
  if (!manifest) return sha256 ? unknownVersion(c) : c.body(null, 204);
  if (manifest.size > 4096) {
    await manifest.body.cancel().catch(() => undefined);
    return releaseUnavailable(c);
  }
  const result = androidReleaseSchema.safeParse(await manifest.json().catch(() => null));
  if (!result.success) return releaseUnavailable(c);
  const release = result.data;
  const key = `android/${release.sha256}.apk`;
  if (!sha256) {
    const apk = await bucket.head(key);
    return apk?.size === release.size ? c.json(release) : releaseUnavailable(c);
  }
  if (sha256 !== release.sha256) return unknownVersion(c);
  const apk = await bucket.get(key);
  if (!apk || apk.size !== release.size) {
    await apk?.body.cancel().catch(() => undefined);
    return releaseUnavailable(c);
  }
  return c.body(apk.body, 200, {
    "Content-Type": apkMime, "Content-Length": String(release.size),
    "Content-Disposition": `attachment; filename="KuroChat-${release.versionName}.apk"`,
  });
}
