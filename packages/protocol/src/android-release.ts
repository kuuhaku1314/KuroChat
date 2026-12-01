import { z } from "zod";

export const apkMime = "application/vnd.android.package-archive";
export const maxApkBytes = 32 * 1024 * 1024;
export const apkHashPattern = /^[a-f0-9]{64}$/;
export const androidReleaseSchema = z.strictObject({
  versionCode: z.int().min(1).max(2_100_000_000),
  versionName: z.string().regex(/^[0-9][a-zA-Z0-9._-]{0,39}$/),
  sha256: z.string().regex(apkHashPattern),
  size: z.int().min(1).max(maxApkBytes),
  notes: z.string().trim().max(1000).optional(),
});
export type AndroidRelease = z.infer<typeof androidReleaseSchema>;
