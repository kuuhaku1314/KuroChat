package party.kuroneko.chat;

import android.app.Activity;
import android.content.ClipboardManager;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.io.File;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.Key;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Function;
import java.text.SimpleDateFormat;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONArray;
import org.json.JSONObject;

@CapacitorPlugin(name = "KuronekoStorage")
public class KuronekoStoragePlugin extends Plugin {
    private static final String CREDENTIAL = "device_credential";
    private static final String KEY_ALIAS = "kuroneko-device-credential-v1";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";
    private LocalDatabase database;
    private ChatBackup backup;
    private final AtomicBoolean filePickerBusy = new AtomicBoolean();

    @Override
    public void load() {
        database = new LocalDatabase(getContext().getApplicationContext());
        backup = new ChatBackup(database, getContext().getFilesDir(), getContext().getCacheDir());
        backup.clearPreview();
    }

    @PluginMethod
    public void query(PluginCall call) {
        String sql = call.getString("sql", "").trim();
        if (!sql.startsWith("SELECT")) {
            call.reject("数据查询格式有误。");
            return;
        }
        try {
            JSONArray args = call.getArray("params", new JSArray());
            String[] params = new String[args.length()];
            for (int index = 0; index < params.length; index++) params[index] = args.getString(index);
            JSArray rows = new JSArray();
            try (Cursor cursor = database.getReadableDatabase().rawQuery(sql, params)) {
                while (cursor.moveToNext()) {
                    JSObject item = new JSObject();
                    for (int field = 0; field < cursor.getColumnCount(); field++) {
                        String column = cursor.getColumnName(field);
                        if (cursor.isNull(field)) item.put(column, JSONObject.NULL);
                        else if (cursor.getType(field) == Cursor.FIELD_TYPE_INTEGER) item.put(column, cursor.getLong(field));
                        else item.put(column, cursor.getString(field));
                    }
                    rows.put(item);
                }
            }
            call.resolve(new JSObject().put("rows", rows));
        } catch (Exception error) {
            call.reject("无法读取本地聊天数据。");
        }
    }

    @PluginMethod
    public void transaction(PluginCall call) {
        try {
            JSArray statements = call.getArray("statements", new JSArray());
            SQLiteDatabase db = database.getWritableDatabase();
            db.beginTransaction();
            try {
                for (int index = 0; index < statements.length(); index++) {
                    JSONObject statement = statements.getJSONObject(index);
                    JSONArray args = statement.optJSONArray("params");
                    List<Object> params = new ArrayList<>();
                    if (args != null) {
                        for (int arg = 0; arg < args.length(); arg++) {
                            params.add(args.isNull(arg) ? null : args.get(arg));
                        }
                    }
                    db.execSQL(statement.getString("sql"), params.toArray());
                }
                db.setTransactionSuccessful();
            } finally {
                db.endTransaction();
            }
            call.resolve();
        } catch (Exception error) {
            call.reject("无法保存本地聊天数据。");
        }
    }

    private SharedPreferences credentials() {
        return getContext().getSharedPreferences("kuroneko_credentials", Context.MODE_PRIVATE);
    }

    private SecretKey key(boolean create) throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        Key existing = store.getKey(KEY_ALIAS, null);
        if (existing instanceof SecretKey) return (SecretKey) existing;
        if (!create) return null;
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build());
        return generator.generateKey();
    }

    @PluginMethod
    public void getToken(PluginCall call) {
        String encrypted = credentials().getString(CREDENTIAL, null);
        String token = null;
        if (encrypted != null) {
            try {
                String[] parts = encrypted.split("\\.", 2);
                SecretKey secret = key(false);
                if (secret != null && parts.length == 2) {
                    Cipher cipher = Cipher.getInstance(TRANSFORMATION);
                    cipher.init(Cipher.DECRYPT_MODE, secret, new GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP)));
                    token = new String(cipher.doFinal(Base64.decode(parts[1], Base64.NO_WRAP)), StandardCharsets.UTF_8);
                }
            } catch (Exception error) {
                call.reject("无法解锁设备凭证。");
                return;
            }
        }
        call.resolve(new JSObject().put("token", token == null ? JSONObject.NULL : token));
    }

    @PluginMethod
    public void setToken(PluginCall call) {
        String token = call.getString("token", "");
        if (!token.matches("knd_[a-f0-9]{64}")) {
            call.reject("设备凭证格式有误。");
            return;
        }
        try {
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.ENCRYPT_MODE, key(true));
            String encrypted = Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP) + "."
                    + Base64.encodeToString(cipher.doFinal(token.getBytes(StandardCharsets.UTF_8)), Base64.NO_WRAP);
            if (!credentials().edit().putString(CREDENTIAL, encrypted).commit()) {
                throw new IllegalStateException("Credential write failed");
            }
            call.resolve();
        } catch (Exception error) {
            call.reject("无法保存设备凭证。");
        }
    }

    @PluginMethod
    public void clearToken(PluginCall call) {
        if (credentials().edit().remove(CREDENTIAL).commit()) call.resolve();
        else call.reject("无法清除设备凭证。");
    }

    @PluginMethod
    public void exportBackup(PluginCall call) {
        String date = new SimpleDateFormat("yyyy-MM-dd", Locale.ROOT).format(new Date());
        String prefix = call.getBoolean("textOnly", false) ? "KuroChat-text-" : "KuroChat-";
        pickFile(call, DownloadFiles.createDocument(prefix + date + ".zip", "application/zip"), "exportBackupResult");
    }

    @PluginMethod
    public void previewBackup(PluginCall call) {
        Intent picker = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        picker.setType("*/*");
        picker.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"application/zip", "application/x-zip-compressed", "application/octet-stream"});
        pickFile(call, picker, "importBackupResult");
    }

    @PluginMethod
    public void confirmImport(PluginCall call) {
        try {
            call.resolve(JSObject.fromJSONObject(backup.confirmImport(call.getString("previewId"))));
        } catch (Exception error) {
            call.reject(error instanceof ChatBackup.Failure ? error.getMessage() : "恢复失败，请检查备份文件和设备剩余空间。");
        }
    }

    @PluginMethod
    public void discardImport(PluginCall call) {
        backup.discardImport(call.getString("previewId"));
        call.resolve();
    }

    private void pickFile(PluginCall call, Intent picker, String callback) {
        if (!filePickerBusy.compareAndSet(false, true)) {
            call.reject("已有文件操作在进行中。");
            return;
        }
        picker.addCategory(Intent.CATEGORY_OPENABLE);
        try {
            startActivityForResult(call, picker, callback);
        } catch (RuntimeException error) {
            filePickerBusy.set(false);
            call.reject("系统文件选择器无法打开。");
        }
    }

    @ActivityCallback
    private void exportBackupResult(PluginCall call, ActivityResult result) {
        finishBackup(call, result, true);
    }

    @ActivityCallback
    private void importBackupResult(PluginCall call, ActivityResult result) {
        finishBackup(call, result, false);
    }

    private void finishBackup(PluginCall call, ActivityResult result, boolean export) {
        Uri uri = selectedFile(result);
        if (call == null || uri == null) {
            filePickerBusy.set(false);
            if (call != null) call.resolve(new JSObject().put("cancelled", true));
            return;
        }
        getBridge().execute(() -> {
            ContentResolver resolver = getContext().getContentResolver();
            try {
                JSONObject summary;
                if (export) {
                    try (OutputStream output = resolver.openOutputStream(uri, "w")) {
                        if (output == null) throw new IOException();
                        summary = backup.exportTo(output, call.getBoolean("textOnly", false));
                    }
                } else {
                    try (InputStream input = resolver.openInputStream(uri)) {
                        if (input == null) throw new IOException();
                        summary = backup.prepareImport(input);
                    }
                }
                call.resolve(JSObject.fromJSONObject(summary));
            } catch (Exception error) {
                if (export) removePartialFile(resolver, uri);
                String fallback = export ? "备份无法写入，请检查存储空间后重试。" : "无法读取备份，请选择 KuroChat 导出的完整 ZIP 文件。";
                call.reject(error instanceof ChatBackup.Failure ? error.getMessage() : fallback);
            } finally {
                filePickerBusy.set(false);
            }
        });
    }

    @PluginMethod
    public void saveImage(PluginCall call) {
        String mime = call.getString("mimeType", "");
        String name = call.getString("name", "KuroChat.jpg");
        File source = imageSource(call);
        if (source == null || !source.isFile() || name.length() > 210 || name.matches(".*[\\\\/].*")
                || !mime.matches("image/(jpeg|png|webp)") || (!call.getBoolean("original", false) && !"image/jpeg".equals(mime))) {
            call.reject("无法读取这张图片。");
            return;
        }
        pickFile(call, DownloadFiles.createDocument(name, mime), "saveImageResult");
    }

    @ActivityCallback
    private void saveImageResult(PluginCall call, ActivityResult result) {
        saveExportResult(call, result, this::imageSource, "图片保存失败，请检查设备存储空间。");
    }

    @PluginMethod
    public void saveArtifact(PluginCall call) {
        String mime = call.getString("mimeType", "");
        String name = call.getString("name", "");
        File source = artifactSource(call);
        if (source == null || !source.isFile() || source.length() < 1 || source.length() > 4L * 1024 * 1024
                || name.isEmpty() || name.length() > 120 || name.matches(".*[\\\\/\\p{Cntrl}].*")
                || !mime.matches("(text/(plain|markdown|csv)|image/(png|jpeg)|application/(json|pdf|vnd\\.openxmlformats-officedocument\\.(spreadsheetml\\.sheet|wordprocessingml\\.document|presentationml\\.presentation)))")) {
            call.reject("无法读取这份导出文件。");
            return;
        }
        pickFile(call, DownloadFiles.createDocument(name, mime), "saveArtifactResult");
    }

    @ActivityCallback
    private void saveArtifactResult(PluginCall call, ActivityResult result) {
        saveExportResult(call, result, this::artifactSource, "文件保存失败，请检查设备存储空间。");
    }

    private void saveExportResult(PluginCall call, ActivityResult result, Function<PluginCall, File> sourceFor, String failure) {
        Uri uri = selectedFile(result);
        if (call == null || uri == null) {
            filePickerBusy.set(false);
            if (call != null) call.resolve(new JSObject().put("cancelled", true));
            return;
        }
        getBridge().execute(() -> {
            ContentResolver resolver = getContext().getContentResolver();
            try {
                File source = sourceFor.apply(call);
                if (source == null) throw new IOException();
                DownloadFiles.copyTo(resolver, source, uri);
                call.resolve(new JSObject().put("cancelled", false));
            } catch (Exception error) {
                removePartialFile(resolver, uri);
                call.reject(failure);
            } finally {
                filePickerBusy.set(false);
            }
        });
    }

    private File imageSource(PluginCall call) {
        String id = call.getString("id", "");
        if (!id.matches("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")) return null;
        return new File(getContext().getFilesDir(), "chat-images/" + id + (call.getBoolean("original", false) ? ".original" : ".jpg"));
    }

    private File artifactSource(PluginCall call) {
        String id = call.getString("id", "");
        if (!id.matches("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")) return null;
        return new File(getContext().getFilesDir(), "chat-exports/" + id);
    }

    private static Uri selectedFile(ActivityResult result) {
        Intent data = result.getData();
        return result.getResultCode() == Activity.RESULT_OK && data != null ? data.getData() : null;
    }

    private static void removePartialFile(ContentResolver resolver, Uri uri) {
        try {
            DocumentsContract.deleteDocument(resolver, uri);
        } catch (Exception ignored) {
            // Some document providers cannot remove a partially written file.
        }
    }

    @PluginMethod
    public void copy(PluginCall call) {
        String text = call.getString("text", "");
        getActivity().runOnUiThread(() -> {
            ClipboardManager clipboard = getContext().getSystemService(ClipboardManager.class);
            if (clipboard == null) call.reject("剪贴板暂不可用。");
            else {
                clipboard.setPrimaryClip(ClipData.newPlainText("KuroChat", text));
                call.resolve();
            }
        });
    }
}
