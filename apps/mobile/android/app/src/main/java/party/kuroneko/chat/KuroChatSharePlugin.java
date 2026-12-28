package party.kuroneko.chat;

import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ProviderInfo;
import android.content.res.AssetFileDescriptor;
import android.graphics.BitmapFactory;
import android.os.CancellationSignal;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.widget.Toast;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.JSONObject;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

@CapacitorPlugin(name = "KuroChatShare")
public class KuroChatSharePlugin extends Plugin {
    // Only the inbox executor touches preferences and the in-flight map.
    // A delayed external provider must not block pending() or finish().
    private static final ScheduledExecutorService io = Executors.newSingleThreadScheduledExecutor();
    private static final Map<String, ScheduledFuture<?>> active = new HashMap<>();
    private static final ThreadPoolExecutor readers = new ThreadPoolExecutor(
            2, 2, 30, TimeUnit.SECONDS, new ArrayBlockingQueue<>(6));
    private static final ExecutorService canceller = Executors.newSingleThreadExecutor();
    private static final int MIB = 1024 * 1024;
    private static final int MAX_TEXT = 65_536;

    private SharedPreferences inbox() {
        return getContext().getSharedPreferences("share-inbox", Context.MODE_PRIVATE);
    }

    private File directory() { return new File(getContext().getCacheDir(), "share-inbox"); }

    static boolean isFreshShare(Intent intent) {
        return intent != null && Intent.ACTION_SEND.equals(intent.getAction())
                && (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) == 0;
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        if (!isFreshShare(intent)) return;
        io.execute(() -> {
            prune();
            if (inbox().getAll().size() + active.size() >= 6) {
                toast("请先处理 KuroChat 中已有的分享。");
                return;
            }
            String id = UUID.randomUUID().toString();
            File file = new File(directory(), id);
            CancellationSignal signal = new CancellationSignal();
            Future<?> read = readers.submit(() -> {
                JSObject item = new JSObject();
                try {
                    receive(getContext().getApplicationContext(), intent, item, file, signal);
                } catch (Exception e) {
                    file.delete();
                    item = new JSObject().put("error", e instanceof ShareError ? e.getMessage() : "无法读取这次分享，请重新选择内容。");
                }
                JSObject received = item;
                io.execute(() -> {
                    ScheduledFuture<?> timeout = active.remove(id);
                    if (timeout == null) {
                        file.delete();
                        return;
                    }
                    timeout.cancel(false);
                    save(id, received);
                });
            });
            active.put(id, io.schedule(() -> {
                if (active.remove(id) == null) return;
                read.cancel(true);
                readers.purge();
                canceller.execute(signal::cancel);
                file.delete();
                save(id, new JSObject().put("error", "读取分享超时，请重新分享。"));
            }, 30, TimeUnit.SECONDS));
        });
    }

    private void save(String id, JSObject item) {
        item.put("id", id).put("received", System.currentTimeMillis());
        if (!inbox().edit().putString(id, item.toString()).commit()) {
            new File(directory(), id).delete();
            toast("设备空间不足，未能接收分享。");
        } else changed();
    }

    private void changed() {
        getBridge().execute(() -> notifyListeners("changed", new JSObject()));
    }

    private void toast(String message) {
        if (getActivity() != null) {
            getActivity().runOnUiThread(() -> Toast.makeText(getContext(), message, Toast.LENGTH_LONG).show());
        }
    }

    private static final class ShareError extends IOException {
        ShareError(String message) { super(message); }
    }

    static void receive(Context context, Intent intent, JSObject item, File copy) throws IOException {
        receive(context, intent, item, copy, new CancellationSignal());
    }

    private static void receive(Context context, Intent intent, JSObject item, File copy, CancellationSignal signal) throws IOException {
        ClipData clip = intent.getClipData();
        if (clip != null && clip.getItemCount() > 1) throw new ShareError("分享时请每次只选择一项。");
        CharSequence text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
        Uri uri = intent.getParcelableExtra(Intent.EXTRA_STREAM);
        if (clip != null && clip.getItemCount() == 1) {
            if (uri == null) uri = clip.getItemAt(0).getUri();
            if (text == null) text = clip.getItemAt(0).getText();
        }
        if (text != null && text.length() > MAX_TEXT) throw new ShareError("分享文字超过 " + MAX_TEXT + " 字，请缩短后再分享。");
        if (text != null && !text.toString().trim().isEmpty()) item.put("text", text.toString());
        if (uri == null) {
            if (!item.has("text")) throw new IOException();
            return;
        }
        String authority = uri.getAuthority();
        if (!ContentResolver.SCHEME_CONTENT.equals(uri.getScheme()) || authority == null || authority.isEmpty()
                || !authority.equals(uri.getHost()) || authority.contains("@") || authority.contains(":")
                || !authority.equals(uri.getEncodedAuthority())) throw new IOException();
        ProviderInfo source = context.getPackageManager().resolveContentProvider(authority, 0);
        if (context.getPackageName().equals(authority) || authority.startsWith(context.getPackageName() + ".") ||
                (source != null && source.applicationInfo.uid == context.getApplicationInfo().uid)) throw new IOException();

        ContentResolver resolver = context.getContentResolver();
        String name = "";
        try (Cursor cursor = resolver.query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null, signal)) {
            if (cursor != null && cursor.moveToFirst() && !cursor.isNull(0)) name = cursor.getString(0);
        } catch (IllegalArgumentException | UnsupportedOperationException ignored) {
            // Some image providers expose a readable stream but no display name.
        }
        signal.throwIfCanceled();
        String mime = resolver.getType(uri);
        if (genericType(mime)) mime = intent.getType();
        name = name.replaceAll("[\\\\/\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]", "_").trim();
        String extension = extension(mime, name);
        if (extension.isEmpty()) throw new ShareError("分享文件支持 JPG、PNG、WebP、PDF、TXT、CSV 和 Markdown。");
        if (name.isEmpty()) name = "分享附件";
        if (name.length() > 92) name = name.substring(0, Character.isHighSurrogate(name.charAt(91)) ? 91 : 92);
        if (!name.toLowerCase(Locale.ROOT).endsWith("." + extension)) name += "." + extension;
        String canonical = canonicalType(extension);
        boolean image = canonical.startsWith("image/");
        File folder = copy.getParentFile();
        if (!folder.isDirectory() && !folder.mkdirs()) throw new IOException();
        signal.throwIfCanceled();
        try (AssetFileDescriptor fd = resolver.openAssetFileDescriptor(uri, "r", signal)) {
            if (fd == null) throw new IOException();
            try (InputStream in = fd.createInputStream(); FileOutputStream out = new FileOutputStream(copy)) {
                signal.setOnCancelListener(() -> {
                    try { in.close(); } catch (IOException ignored) {}
                });
                try {
                    byte[] buffer = new byte[32768];
                    int size = 0, n;
                    while ((n = in.read(buffer)) != -1) {
                        signal.throwIfCanceled();
                        size += n;
                        if (size > (image ? 20 : 4) * MIB) throw new ShareError(image ? "分享图片不能超过 20 MiB。" : "分享文件不能超过 4 MiB。");
                        out.write(buffer, 0, n);
                    }
                    if (size == 0) throw new ShareError("分享的文件是空的。");
                } finally {
                    signal.setOnCancelListener(null);
                }
            }
        }
        checkType(copy, canonical);
        item.put("name", name).put("mime", canonical);
    }

    static void checkType(File copy, String mime) throws IOException {
        if (mime.startsWith("image/")) {
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            BitmapFactory.decodeFile(copy.getAbsolutePath(), bounds);
            if (!mime.equals(bounds.outMimeType) || bounds.outWidth <= 0 || bounds.outHeight <= 0 ||
                    (long) bounds.outWidth * bounds.outHeight > 48_000_000) throw new ShareError("分享的图片无法识别或尺寸过大。");
        } else if ("application/pdf".equals(mime)) {
            try (FileInputStream in = new FileInputStream(copy)) {
                for (byte b : "%PDF-".getBytes(StandardCharsets.US_ASCII)) {
                    if (in.read() != b) throw new ShareError("分享的 PDF 文件格式有误。");
                }
            }
        }
    }

    private static boolean genericType(String mime) {
        return mime == null || mime.isEmpty() || "application/octet-stream".equals(mime)
                || "*/*".equals(mime) || mime.endsWith("/*");
    }

    private static String canonicalType(String ext) {
        switch (ext) {
            case "jpg": case "jpeg": return "image/jpeg";
            case "png": return "image/png";
            case "webp": return "image/webp";
            case "pdf": return "application/pdf";
            case "txt": return "text/plain";
            case "csv": return "text/csv";
            case "md": case "markdown": return "text/markdown";
            default: return "";
        }
    }

    static String extension(String mime, String name) {
        String type = mime == null ? "" : mime.split(";", 2)[0].trim().toLowerCase(Locale.ROOT);
        String ext = name.contains(".") ? name.substring(name.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT) : "";
        String declared = canonicalType(ext);
        if (type.equals("text/x-markdown")) type = "text/markdown";
        if (type.equals("application/csv") || type.equals("text/comma-separated-values")
                || type.equals("text/x-comma-separated-values") || (type.equals("application/vnd.ms-excel") && ext.equals("csv"))) {
            type = "text/csv";
        }
        if (!declared.isEmpty() && (genericType(type) || declared.equals(type)
                || (type.equals("text/plain") && declared.startsWith("text/")))) return ext;
        if (!declared.isEmpty()) return "";
        switch (type) {
            case "image/jpeg": return "jpg";
            case "image/png": return "png";
            case "image/webp": return "webp";
            case "application/pdf": return "pdf";
            case "text/plain": return "txt";
            case "text/csv": return "csv";
            case "text/markdown": return "md";
            default: return "";
        }
    }

    private void prune() {
        long stale = System.currentTimeMillis() - 86400000L;
        for (String id : inbox().getAll().keySet()) {
            try {
                if (new JSONObject(inbox().getString(id, "")).getLong("received") >= stale) continue;
            } catch (Exception ignored) {}
            dismiss(id);
        }
        File[] files = directory().listFiles();
        if (files != null) for (File f : files) if (!active.containsKey(f.getName()) && !inbox().contains(f.getName())) f.delete();
    }

    @PluginMethod
    public void pending(PluginCall call) {
        io.execute(() -> {
            try {
                prune();
                JSONObject first = null;
                for (Object json : inbox().getAll().values()) {
                    JSONObject item = new JSONObject((String) json);
                    if (first == null || item.getLong("received") < first.getLong("received")) first = item;
                }
                if (first != null && first.has("name")) {
                    File file = new File(directory(), first.getString("id"));
                    if (file.isFile()) first.put("uri", Uri.fromFile(file).toString());
                    else first.put("error", "分享的临时文件已过期，请重新分享。");
                }
                call.resolve(new JSObject().put("item", first == null ? JSONObject.NULL : first));
            } catch (Exception e) { call.reject("无法读取待处理的分享。"); }
        });
    }

    private boolean dismiss(String id) {
        if (!inbox().edit().remove(id).commit()) return false;
        new File(directory(), id).delete();
        return true;
    }

    @PluginMethod
    public void finish(PluginCall call) {
        String id = call.getString("id", "");
        if (!id.matches("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")) { call.reject("无效的分享。"); return; }
        io.execute(() -> {
            if (!dismiss(id)) { call.reject("无法保存分享状态，请重试。"); return; }
            call.resolve();
            changed();
        });
    }
}
