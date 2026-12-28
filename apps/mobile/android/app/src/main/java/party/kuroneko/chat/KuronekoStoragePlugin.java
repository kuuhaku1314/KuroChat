package party.kuroneko.chat;

import android.app.Activity;
import android.content.ClipboardManager;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Intent;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteCursor;
import android.net.Uri;
import android.provider.DocumentsContract;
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
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Pattern;
import java.util.function.Function;
import java.text.SimpleDateFormat;
import org.json.JSONArray;
import org.json.JSONObject;

@CapacitorPlugin(name = "KuronekoStorage")
public class KuronekoStoragePlugin extends Plugin {
    // Serialize operations on the same database and backup staging area
    // without blocking the bridge's shared plugin thread.
    private static final ExecutorService storageIo = Executors.newSingleThreadExecutor();
    private static final ExecutorService exports = Executors.newSingleThreadExecutor();
    private static final Pattern MUTATION = Pattern.compile(
            "(?:INSERT(?: OR (?:REPLACE|IGNORE))? INTO|UPDATE|DELETE FROM)\\s+"
            + "(?:conversations|messages|reply_attempts|settings)\\b[^;]*");
    private static final String UUID_PATTERN = "[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}";
    private static final Pattern INVALID_FILENAME = Pattern.compile("[\\\\/\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]");
    private LocalDatabase database;
    private DeviceCredentials credentials;
    private ChatBackup backup;
    private final AtomicBoolean filePickerBusy = new AtomicBoolean();

    @Override
    public void load() {
        database = new LocalDatabase(getContext().getApplicationContext());
        backup = new ChatBackup(database, getContext().getFilesDir(), getContext().getCacheDir());
        credentials = new DeviceCredentials(getContext());
        storageIo.execute(backup::clearPreview);
        File directory = new File(getContext().getFilesDir(), "chat-exports");
        exports.execute(() -> {
            File[] files = directory.listFiles();
            if (files == null) return;
            long stale = System.currentTimeMillis() - 86_400_000L;
            for (File file : files) {
                if (file.getName().matches(UUID_PATTERN) && file.lastModified() < stale) file.delete();
            }
        });
    }

    @Override
    protected void handleOnDestroy() {
        storageIo.execute(database::close);
    }

    @PluginMethod
    public void query(PluginCall call) {
        storageIo.execute(() -> queryRows(call));
    }

    static Cursor select(SQLiteDatabase db, String sql, JSONArray args) {
        // SQLiteDatabase.rawQuery binds strings only and cannot bind nulls.
        return db.rawQueryWithFactory((database, driver, table, query) -> {
            for (int i = 0; i < args.length(); i++) {
                if (args.isNull(i)) query.bindNull(i + 1);
                else query.bindString(i + 1, args.optString(i));
            }
            return new SQLiteCursor(driver, table, query);
        }, sql, null, null);
    }

    private void queryRows(PluginCall call) {
        String sql = call.getString("sql", "").trim();
        if (!sql.startsWith("SELECT")) {
            call.reject("数据查询格式有误。");
            return;
        }
        try {
            JSONArray args = call.getArray("params", new JSArray());
            JSArray rows = new JSArray();
            try (Cursor cursor = select(database.getReadableDatabase(), sql, args)) {
                while (cursor.moveToNext()) {
                    JSObject item = new JSObject();
                    for (int field = 0; field < cursor.getColumnCount(); field++) {
                        String column = cursor.getColumnName(field);
                        if (cursor.isNull(field)) item.put(column, JSONObject.NULL);
                        else if (cursor.getType(field) == Cursor.FIELD_TYPE_INTEGER) item.put(column, cursor.getLong(field));
                        else if (cursor.getType(field) == Cursor.FIELD_TYPE_FLOAT) item.put(column, cursor.getDouble(field));
                        else if (cursor.getType(field) == Cursor.FIELD_TYPE_BLOB) throw new IOException();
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
        storageIo.execute(() -> writeRows(call));
    }

    private void writeRows(PluginCall call) {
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
                    String sql = statement.getString("sql").trim();
                    if (!MUTATION.matcher(sql).matches()) throw new IllegalArgumentException();
                    db.execSQL(sql, params.toArray());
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

    @PluginMethod
    public void getToken(PluginCall call) {
        try {
            String token = credentials.read();
            call.resolve(new JSObject().put("token", token == null ? JSONObject.NULL : token));
        } catch (Exception error) {
            call.reject("无法解锁设备凭证。");
        }
    }

    @PluginMethod
    public void setToken(PluginCall call) {
        String token = call.getString("token", "");
        if (!token.matches("knd_[a-f0-9]{64}")) {
            call.reject("设备凭证格式有误。");
            return;
        }
        try {
            credentials.write(token);
            call.resolve();
        } catch (Exception error) {
            call.reject("无法保存设备凭证。");
        }
    }

    @PluginMethod
    public void clearToken(PluginCall call) {
        try {
            credentials.clear();
            call.resolve();
        } catch (Exception error) {
            call.reject("无法清除设备凭证。");
        }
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
        storageIo.execute(() -> restore(call));
    }

    private void restore(PluginCall call) {
        try {
            call.resolve(JSObject.fromJSONObject(backup.confirmImport(call.getString("previewId"))));
        } catch (Exception error) {
            call.reject(error instanceof ChatBackup.Failure ? error.getMessage() : "恢复失败，请检查备份文件和设备剩余空间。");
        }
    }

    @PluginMethod
    public void discardImport(PluginCall call) {
        storageIo.execute(() -> {
            backup.discardImport(call.getString("previewId"));
            call.resolve();
        });
    }

    private void pickFile(PluginCall call, Intent picker, String callback) {
        if (!filePickerBusy.compareAndSet(false, true)) {
            call.reject("已有文件操作在进行中。");
            return;
        }
        picker.addCategory(Intent.CATEGORY_OPENABLE);
        getActivity().runOnUiThread(() -> {
            try {
                if (getActivity().isFinishing() || getActivity().isDestroyed()) throw new IllegalStateException();
                startActivityForResult(call, picker, callback);
            } catch (RuntimeException error) {
                filePickerBusy.set(false);
                call.reject("系统文件选择器无法打开。");
            }
        });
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
        storageIo.execute(() -> {
            ContentResolver resolver = getContext().getContentResolver();
            try {
                JSONObject summary;
                if (export) {
                    try (OutputStream output = DownloadFiles.openOutput(resolver, uri)) {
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
        if (source == null || !source.isFile() || name.trim().isEmpty() || name.length() > 210 || INVALID_FILENAME.matcher(name).find()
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
                || name.trim().isEmpty() || name.length() > 120 || INVALID_FILENAME.matcher(name).find()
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
        exports.execute(() -> {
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
        if (!id.matches(UUID_PATTERN)) return null;
        return new File(getContext().getFilesDir(), "chat-images/" + id + (call.getBoolean("original", false) ? ".original" : ".jpg"));
    }

    private File artifactSource(PluginCall call) {
        String id = call.getString("id", "");
        if (!id.matches(UUID_PATTERN)) return null;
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
