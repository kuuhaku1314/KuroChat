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
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.HashSet;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.net.ssl.HttpsURLConnection;

@CapacitorPlugin(name = "KuroChatUpdater")
public class KuroChatUpdaterPlugin extends Plugin {
    private static final String MIME = "application/vnd.android.package-archive";
    private static final int MAX_BYTES = 32 * 1024 * 1024;
    private static final ExecutorService downloads = Executors.newSingleThreadExecutor();
    private final AtomicBoolean running = new AtomicBoolean(false);

    @Override
    public void load() {
        downloads.execute(() -> {
            File ready = verifiedApk();
            if (!ready.isFile()) return;
            try {
                PackageManager pm = getContext().getPackageManager();
                PackageInfo cached = pm.getPackageArchiveInfo(ready.getAbsolutePath(), 0);
                PackageInfo current = pm.getPackageInfo(getContext().getPackageName(), 0);
                if (cached == null || version(cached) <= version(current)
                        || ready.lastModified() < System.currentTimeMillis() - 86_400_000L) ready.delete();
            } catch (Exception ignored) {
                // A pending document-picker result may still need its private copy.
            }
        });
    }

    private void onActiveScreen(PluginCall call, Runnable action) {
        Activity activity = getActivity();
        if (activity == null) {
            running.set(false);
            call.reject("请重新打开应用并检查更新。");
            return;
        }
        activity.runOnUiThread(() -> {
            if (activity.isFinishing() || activity.isDestroyed()) {
                running.set(false);
                call.reject("请重新打开应用并检查更新。");
                return;
            }
            action.run();
        });
    }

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
        onActiveScreen(call, () -> {
            try {
                if (Build.VERSION.SDK_INT >= 26 && !getContext().getPackageManager().canRequestPackageInstalls()) {
                    Intent permission = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + packageName));
                    getActivity().startActivity(permission);
                    running.set(false);
                    call.resolve(new JSObject().put("status", "permission"));
                } else {
                    downloads.execute(() -> prepare(call, gatewayOrigin, packageName, hash, size, build));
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
            PackageInfo candidate = checkPackage(manager, installed, download, packageName, build);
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
            onActiveScreen(call, () -> {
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
        downloads.execute(() -> {
            // The process and cache may have changed while the system picker was open.
            File ready = verifiedApk();
            try {
                checkDigest(ready, call.getInt("size", 0), call.getString("sha256", ""));
                String packageName = getContext().getPackageName();
                PackageManager manager = getContext().getPackageManager();
                PackageInfo installed = manager.getPackageInfo(packageName, signingFlags());
                checkPackage(manager, installed, ready, packageName, call.getInt("versionCode", 0));
            } catch (Exception invalid) {
                running.set(false);
                call.reject("更新包已失效，请重新下载。");
                return;
            }
            if (destination == null) {
                openInstaller(call, false);
                return;
            }
            ContentResolver resolver = getContext().getContentResolver();
            boolean saved = false;
            try {
                DownloadFiles.copyTo(resolver, ready, destination);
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
        onActiveScreen(call, () -> {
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
            if (connection.getResponseCode() != 200 || !validHeaders(connection.getContentType(),
                    connection.getContentLengthLong(), size)) throw new IOException("更新包格式或大小验证失败。");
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
                        getBridge().execute(() -> notifyListeners("updateProgress", new JSObject().put("percent", percent)));
                        lastPercent = percent;
                    }
                }
                if (received != size) throw new IOException("更新包大小验证失败。");
            }
            compareHash(digest, hash);
        } finally {
            connection.disconnect();
        }
    }

    static boolean validHeaders(String type, long length, int expected) {
        return type != null && MIME.equalsIgnoreCase(type.split(";", 2)[0].trim())
                && (length == -1 || length == expected);
    }

    private static void compareHash(MessageDigest digest, String hash) throws IOException {
        if (!hash.matches("[a-f0-9]{64}")) throw new IOException();
        byte[] expected = new byte[32];
        for (int i = 0; i < expected.length; i++) {
            expected[i] = (byte) Integer.parseInt(hash.substring(i * 2, i * 2 + 2), 16);
        }
        if (!MessageDigest.isEqual(expected, digest.digest())) throw new IOException("更新包校验值验证失败。");
    }

    static void checkDigest(File file, int size, String hash) throws Exception {
        if (!file.isFile() || size < 1 || size > MAX_BYTES || file.length() != size) throw new IOException();
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (FileInputStream in = new FileInputStream(file)) {
            byte[] buffer = new byte[64 * 1024];
            for (int count; (count = in.read(buffer)) != -1; ) digest.update(buffer, 0, count);
        }
        compareHash(digest, hash);
    }

    private static PackageInfo checkPackage(PackageManager pm, PackageInfo installed, File apk,
                                            String packageName, int build) throws IOException {
        PackageInfo candidate = pm.getPackageArchiveInfo(apk.getAbsolutePath(), signingFlags());
        if (candidate == null || version(installed) >= build || !packageName.equals(candidate.packageName)
                || version(candidate) != build || !sameSigners(installed, candidate)) {
            throw new IOException("更新包的版本或签名验证失败。");
        }
        return candidate;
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
