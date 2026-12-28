import { App } from "@capacitor/app";
import { Capacitor, registerPlugin } from "@capacitor/core";
import type { PluginListenerHandle } from "@capacitor/core";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AndroidRelease } from "@kuroneko/protocol/android-release";
import { androidReleaseSchema } from "@kuroneko/protocol/android-release";
import { fetchAndroidRelease } from "./api";

declare const __KUROCHAT_LOCAL__: boolean;
const supported = !__KUROCHAT_LOCAL__ && Capacitor.getPlatform() === "android";
const requiredReleaseKey = "kurochat-required-android-release";

function requiredRelease(): AndroidRelease | undefined {
  try {
    return androidReleaseSchema.safeParse(JSON.parse(localStorage.getItem(requiredReleaseKey) ?? "null")).data;
  } catch { return; }
}

function rememberRelease(release: AndroidRelease | null) {
  try {
    if (release) localStorage.setItem(requiredReleaseKey, JSON.stringify(release));
    else localStorage.removeItem(requiredReleaseKey);
  } catch { /* The current app session can still apply the update. */ }
}

const Updater = registerPlugin<{
  downloadAndInstall(release: Pick<AndroidRelease, "sha256" | "size" | "versionCode">):
    Promise<{ status: "permission" } | { status: "installer"; savedCopy: boolean }>;
  addListener(name: "updateProgress", listener: (event: { percent: number }) => void): Promise<PluginListenerHandle>;
}>("KuroChatUpdater");

export function useAppUpdate() {
  const [release, setRelease] = useState<AndroidRelease | null>(null);
  const [version, setVersion] = useState("");
  const [status, setStatus] = useState("");
  const [checking, setChecking] = useState(false);
  const [starting, setStarting] = useState(supported);
  const [progress, setProgress] = useState<number | null>(null);
  const lastCheck = useRef(0);
  const checkRunning = useRef(false);
  const installRunning = useRef(false);

  const check = useCallback(async (interactive = false) => {
    if (!supported || checkRunning.current || installRunning.current) return;
    if (!interactive && Date.now() - lastCheck.current < 15 * 60_000) return;
    checkRunning.current = true;
    setChecking(true);
    if (interactive) setStatus("");
    try {
      const current = await App.getInfo();
      const installed = Number(current.build);
      setVersion(current.version);
      const known = requiredRelease();
      if (known && known.versionCode > installed) setRelease(known);
      else rememberRelease(null);
      const latest = await fetchAndroidRelease();
      lastCheck.current = Date.now();
      const newRelease = latest && latest.versionCode > installed ? latest : null;
      setRelease(newRelease);
      rememberRelease(newRelease);
      if (interactive && !newRelease) setStatus("当前没有可安装的新版本。");
    } catch {
      if (interactive) setStatus("检查更新失败，请稍后重试。");
    } finally {
      checkRunning.current = false;
      setChecking(false);
      setStarting(false);
    }
  }, []);

  useEffect(() => {
    if (!supported) return;
    void check();
    const reconnect = () => { void check(); };
    window.addEventListener("online", reconnect);
    const foreground = App.addListener("appStateChange", ({ isActive }) => { if (isActive) void check(); });
    const download = Updater.addListener("updateProgress", ({ percent }) => {
      if (installRunning.current) setProgress(percent);
    });
    return () => {
      window.removeEventListener("online", reconnect);
      void foreground.then((handle) => handle.remove()).catch(() => undefined);
      void download.then((handle) => handle.remove()).catch(() => undefined);
    };
  }, [check]);

  async function install() {
    if (!release || !supported || installRunning.current || checkRunning.current) return;
    installRunning.current = true;
    setStatus("");
    setProgress(0);
    try {
      const { sha256, size, versionCode } = release;
      const result = await Updater.downloadAndInstall({ sha256, size, versionCode });
      if (result.status === "permission") {
        setStatus("允许 KuroChat 安装应用后，返回这里再次点下载安装。");
      } else {
        setStatus(result.savedCopy ? "安装包副本已保存，请在安卓安装界面确认更新。" : "请在安卓安装界面确认更新。安装包副本未保存。");
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "下载更新失败，请重试。");
    } finally {
      installRunning.current = false;
      setProgress(null);
    }
  }

  return { supported, release, version, status, starting, checking, progress, check, install };
}
