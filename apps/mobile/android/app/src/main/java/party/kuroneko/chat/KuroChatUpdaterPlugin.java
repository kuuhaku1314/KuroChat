package party.kuroneko.chat;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.Uri;
import android.os.Build;
import android.os.SystemClock;
import android.provider.DocumentsContract;
import android.provider.Settings;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.HashSet;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.net.ssl.HttpsURLConnection;

@CapacitorPlugin(name = "KuroChatUpdater")
public class KuroChatUpdaterPlugin extends Plugin {
    private static final String MIME = "application/vnd.android.package-archive";
    private static final int MAX_BYTES = 32 * 1024 * 1024;
    private final AtomicBoolean running = new AtomicBoolean(false);

    @PluginMethod
    public void downloadAndInstall(PluginCall call) {
        String hash = call.getString("sha256", "");
        int size = call.getInt("size", 0);
        int build = call.getInt("versionCode", 0);
        String gatewayOrigin = getConfig().getString("gatewayOrigin", "");
        String packageName = getContext().getPackageName();
        if (!gatewayOrigin.startsWith("https://") || !hash.matches("[a-f0-9]{64}")
                || size < 1 || size > MAX_BYTES || build < 1 || build > 2_100_000_000) {
            call.reject("无法安装这个更新包。");
            return;
        }
        if (!running.compareAndSet(false, true)) {
            call.reject("已有更新正在下载。");
            return;
        }
        getActivity().runOnUiThread(() -> {
            try {
                if (Build.VERSION.SDK_INT >= 26 && !getContext().getPackageManager().canRequestPackageInstalls()) {
                    Intent permission = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + packageName));
                    getActivity().startActivity(permission);
                    running.set(false);
                    call.resolve(new JSObject().put("status", "permission"));
                } else {
                    getBridge().execute(() -> prepare(call, gatewayOrigin, packageName, hash, size, build));
                }
            } catch (Exception error) {
                running.set(false);
                call.reject("无法打开安卓安装设置。");
            }
        });
    }

    private void prepare(PluginCall call, String gatewayOrigin, String packageName, String hash, int size, int build) {
        File ready = verifiedApk();
        File directory = ready.getParentFile();
        File download = new File(directory, "download.apk");
        String name;
        try {
            if (!directory.isDirectory() && !directory.mkdirs()) throw new IOException();
            PackageManager manager = getContext().getPackageManager();
            PackageInfo installed = manager.getPackageInfo(packageName, signingFlags());
            if (version(installed) >= build) throw new IOException("这个版本已经安装。");
            downloadApk(gatewayOrigin, download, hash, size);
            PackageInfo candidate = manager.getPackageArchiveInfo(download.getAbsolutePath(), signingFlags());
            if (candidate == null || !packageName.equals(candidate.packageName) || version(candidate) != build ||
                    !sameSigners(installed, candidate)) throw new IOException("更新包的版本或签名验证失败。");
            if ((ready.exists() && !ready.delete()) || !download.renameTo(ready)) throw new IOException();
            String label = candidate.versionName;
            name = "KuroChat-" + (label != null && label.matches("[0-9][a-zA-Z0-9._-]{0,39}") ? label : build) + ".apk";
        } catch (Exception error) {
            running.set(false);
            call.reject(error instanceof IOException && error.getMessage() != null &&
                    (error.getMessage().equals("这个版本已经安装。") || error.getMessage().endsWith("验证失败。"))
                    ? error.getMessage() : "更新下载失败，请重新检查版本和网络连接。");
            return;
        } finally {
            if (download.isFile()) download.delete();
        }
        if (Build.VERSION.SDK_INT >= 29) {
            boolean saved = false;
            try {
                DownloadFiles.publish(getContext().getContentResolver(), ready, name, MIME);
                saved = true;
            } catch (IOException | RuntimeException ignored) {
                // The verified private copy remains available for installation.
            }
            openInstaller(call, saved);
        } else {
            getActivity().runOnUiThread(() -> {
                try { startActivityForResult(call, DownloadFiles.createDocument(name, MIME), "saveUpdateResult"); }
                catch (RuntimeException unavailable) { openInstaller(call, false); }
            });
        }
    }

    @ActivityCallback
    private void saveUpdateResult(PluginCall call, ActivityResult result) {
        if (call == null) {
            running.set(false);
            return;
        }
        Uri destination = result.getResultCode() == Activity.RESULT_OK && result.getData() != null
                ? result.getData().getData() : null;
        if (destination == null) {
            openInstaller(call, false);
            return;
        }
        getBridge().execute(() -> {
            ContentResolver resolver = getContext().getContentResolver();
            boolean saved = false;
            try {
                DownloadFiles.copyTo(resolver, verifiedApk(), destination);
                saved = true;
            } catch (IOException | RuntimeException ignored) {
                try { DocumentsContract.deleteDocument(resolver, destination); }
                catch (IOException | RuntimeException unavailable) { /* The document provider may refuse deletion. */ }
            }
            openInstaller(call, saved);
        });
    }

    private File verifiedApk() {
        return new File(getContext().getCacheDir(), "apk-updates/KuroChat.apk");
    }

    private void openInstaller(PluginCall call, boolean savedCopy) {
        getActivity().runOnUiThread(() -> {
            try {
                Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".updates", verifiedApk());
                Intent installer = new Intent(Intent.ACTION_VIEW);
                installer.setDataAndType(uri, MIME);
                installer.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                getActivity().startActivity(installer);
                call.resolve(new JSObject().put("status", "installer").put("savedCopy", savedCopy));
            } catch (Exception error) {
                call.reject("无法打开安卓安装界面。");
            } finally {
                running.set(false);
            }
        });
    }

    private void downloadApk(String gatewayOrigin, File file, String hash, int size) throws Exception {
        HttpsURLConnection connection = (HttpsURLConnection) new URL(gatewayOrigin + "/v1/app-update/" + hash).openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(15_000);
        connection.setReadTimeout(15_000);
        connection.setRequestProperty("Accept-Encoding", "identity");
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        long deadline = SystemClock.elapsedRealtime() + 120_000;
        try {
            if (connection.getResponseCode() != 200 || !MIME.equals(connection.getContentType())) throw new IOException();
            int contentLength = connection.getContentLength();
            if (contentLength != -1 && contentLength != size) throw new IOException("更新包大小验证失败。");
            try (InputStream input = connection.getInputStream(); FileOutputStream output = new FileOutputStream(file)) {
                byte[] buffer = new byte[64 * 1024];
                int received = 0;
                int lastPercent = -1;
                for (int count; (count = input.read(buffer)) != -1; ) {
                    received += count;
                    if (received > size || SystemClock.elapsedRealtime() >= deadline) throw new IOException();
                    output.write(buffer, 0, count);
                    digest.update(buffer, 0, count);
                    int percent = (int) (received * 100L / size);
                    if (percent != lastPercent) {
                        notifyListeners("updateProgress", new JSObject().put("percent", percent));
                        lastPercent = percent;
                    }
                }
                if (received != size) throw new IOException("更新包大小验证失败。");
            }
            byte[] expected = new byte[32];
            for (int i = 0; i < expected.length; i++) {
                expected[i] = (byte) Integer.parseInt(hash.substring(i * 2, i * 2 + 2), 16);
            }
            if (!MessageDigest.isEqual(expected, digest.digest())) throw new IOException("更新包校验值验证失败。");
        } finally {
            connection.disconnect();
        }
    }

    @SuppressWarnings("deprecation")
    private static int signingFlags() {
        return Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
    }

    @SuppressWarnings("deprecation")
    private static long version(PackageInfo info) {
        return Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
    }

    @SuppressWarnings("deprecation")
    private static Signature[] signers(PackageInfo info) {
        if (Build.VERSION.SDK_INT < 28) return info.signatures;
        return info.signingInfo == null ? null : info.signingInfo.getApkContentsSigners();
    }

    private static boolean sameSigners(PackageInfo installed, PackageInfo candidate) {
        Signature[] expected = signers(installed);
        Signature[] found = signers(candidate);
        return expected != null && expected.length > 0 && found != null &&
                new HashSet<>(Arrays.asList(expected)).equals(new HashSet<>(Arrays.asList(found)));
    }
}
