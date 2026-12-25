package party.kuroneko.chat;

import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ProviderInfo;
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
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

@CapacitorPlugin(name = "KuroChatShare")
public class KuroChatSharePlugin extends Plugin {
    private static final ExecutorService io = Executors.newSingleThreadExecutor();
    private static final int MIB = 1024 * 1024;
    private static final int MAX_TEXT = 65_536;

    private SharedPreferences inbox() {
        return getContext().getSharedPreferences("share-inbox", Context.MODE_PRIVATE);
    }

    private File directory() { return new File(getContext().getCacheDir(), "share-inbox"); }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        if (intent == null || !Intent.ACTION_SEND.equals(intent.getAction())) return;
        io.execute(() -> {
            prune();
            if (inbox().getAll().size() >= 6) { toast("请先处理 KuroChat 中已有的分享。"); return; }
            String id = UUID.randomUUID().toString();
            JSObject item = new JSObject();
            try {
                receive(getContext(), intent, item, new File(directory(), id));
            } catch (Exception e) {
                new File(directory(), id).delete();
                item = new JSObject().put("error", e instanceof IOException && e.getMessage() != null
                    && e.getMessage().startsWith("分享") ? e.getMessage() : "无法读取这次分享，请重新选择内容。");
            }
            item.put("id", id).put("received", System.currentTimeMillis());
            if (!inbox().edit().putString(id, item.toString()).commit()) {
                new File(directory(), id).delete();
                toast("设备空间不足，未能接收分享。");
            } else notifyListeners("changed", new JSObject());
        });
    }

    private void toast(String message) {
        getActivity().runOnUiThread(() -> Toast.makeText(getContext(), message, Toast.LENGTH_LONG).show());
    }

    static void receive(Context context, Intent intent, JSObject item, File copy) throws IOException {
        ClipData clip = intent.getClipData();
        if (clip != null && clip.getItemCount() > 1) throw new IOException("分享时请每次只选择一项。");
        CharSequence text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
        Uri uri = intent.getParcelableExtra(Intent.EXTRA_STREAM);
        if (clip != null && clip.getItemCount() == 1) {
            if (uri == null) uri = clip.getItemAt(0).getUri();
            if (text == null) text = clip.getItemAt(0).getText();
        }
        if (text != null && text.length() > MAX_TEXT) throw new IOException("分享文字超过 " + MAX_TEXT + " 字，请缩短后再分享。");
        if (text != null && !text.toString().trim().isEmpty()) item.put("text", text.toString());
        if (uri == null) {
            if (!item.has("text")) throw new IOException();
            return;
        }
        if (!ContentResolver.SCHEME_CONTENT.equals(uri.getScheme()) || uri.getAuthority() == null) throw new IOException();
        ProviderInfo source = context.getPackageManager().resolveContentProvider(uri.getAuthority(), 0);
        if (context.getPackageName().equals(uri.getAuthority()) || uri.getAuthority().startsWith(context.getPackageName() + ".") ||
            (source != null && source.applicationInfo.uid == context.getApplicationInfo().uid)) throw new IOException();

        ContentResolver resolver = context.getContentResolver();
        String name = "";
        try (Cursor cursor = resolver.query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst() && !cursor.isNull(0)) name = cursor.getString(0);
        } catch (IllegalArgumentException | UnsupportedOperationException ignored) {
            // Some image providers expose a readable stream but no display name.
        }
        String mime = resolver.getType(uri);
        if (mime == null || "application/octet-stream".equals(mime)) mime = intent.getType();
        name = name.replaceAll("[\\\\/\\p{Cntrl}]", "_").trim();
        String extension = extension(mime, name);
        if (extension.isEmpty()) throw new IOException("分享文件支持 JPG、PNG、WebP、PDF、TXT、CSV 和 Markdown。");
        if (name.isEmpty()) name = "分享附件";
        if (name.length() > 92) name = name.substring(0, 92);
        if (!name.toLowerCase(Locale.ROOT).endsWith("." + extension)) name += "." + extension;
        boolean image = extension.equals("jpg") || extension.equals("jpeg") || extension.equals("png") || extension.equals("webp");
        File folder = copy.getParentFile();
        if (!folder.isDirectory() && !folder.mkdirs()) throw new IOException();
        try (InputStream in = resolver.openInputStream(uri); FileOutputStream out = new FileOutputStream(copy)) {
            if (in == null) throw new IOException();
            byte[] buffer = new byte[32768];
            int size = 0, n;
            while ((n = in.read(buffer)) != -1) {
                size += n;
                if (size > (image ? 20 : 4) * MIB) throw new IOException(image ? "分享图片不能超过 20 MiB。" : "分享文件不能超过 4 MiB。");
                out.write(buffer, 0, n);
            }
            if (size == 0) throw new IOException("分享的文件是空的。");
        }
        item.put("name", name).put("mime", image && mime != null ? mime : "application/octet-stream");
    }

    static String extension(String mime, String name) {
        String ext = name.substring(name.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT);
        if (name.contains(".") && ext.matches("jpg|jpeg|png|webp|pdf|txt|csv|md|markdown")) return ext;
        switch (mime == null ? "" : mime) {
            case "image/jpeg": return "jpg";
            case "image/png": return "png";
            case "image/webp": return "webp";
            case "application/pdf": return "pdf";
            case "text/plain": return "txt";
            case "text/csv": case "application/csv": return "csv";
            case "text/markdown": case "text/x-markdown": return "md";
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
        if (files != null) for (File f : files) if (!inbox().contains(f.getName())) f.delete();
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
        if (!id.matches("[a-f0-9-]{36}")) { call.reject("无效的分享。"); return; }
        io.execute(() -> {
            if (!dismiss(id)) { call.reject("无法保存分享状态，请重试。"); return; }
            call.resolve();
            notifyListeners("changed", new JSObject());
        });
    }
}
