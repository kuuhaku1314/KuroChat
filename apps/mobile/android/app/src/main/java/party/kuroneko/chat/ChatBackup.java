package party.kuroneko.chat;

import android.content.ContentValues;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.util.JsonReader;
import android.util.JsonToken;
import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.StringReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.zip.CRC32;
import java.util.zip.CheckedInputStream;
import java.util.zip.Deflater;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.util.zip.ZipOutputStream;
import org.json.JSONArray;
import org.json.JSONObject;

final class ChatBackup {
    private static final String FORMAT = "kuroneko-chat";
    private static final int VERSION = 1;
    private static final String MANIFEST = "manifest.json";
    private static final long MIB = 1024L * 1024;
    private static final long MAX_MANIFEST = 12 * MIB;
    private static final long MAX_TOTAL = 512 * MIB;
    private static final long MAX_PACKED = MAX_TOTAL + 16 * MIB;
    private static final int MAX_ROWS = 20_000;
    private static final String UUID_PATTERN = "[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}";
    private static final String[] CHATS = {"id", "title", "model_key", "created_at", "updated_at",
            "reasoning_effort", "custom_instructions", "answer_detail", "pinned_at"};
    private static final String[] MESSAGES = {"id", "conversation_id", "role", "text", "status", "error", "created_at",
            "image_json", "citations_json", "document_json", "image_generation", "reasoning_effort", "details_json", "finish_reason", "voice_reply"};
    private final LocalDatabase database;
    private final File files;
    private final File staging;
    private String previewId;

    static final class Failure extends IOException {
        Failure(String message) { super(message); }
    }

    ChatBackup(LocalDatabase database, File files, File cache) {
        this.database = database;
        this.files = files;
        this.staging = new File(cache, "kuroneko-backup-work");
    }

    JSONObject exportTo(OutputStream destination, boolean textOnly) throws Exception {
        SQLiteDatabase db = database.getReadableDatabase();
        Manifest manifest;
        db.beginTransaction();
        try {
            long[] budget = {MAX_MANIFEST};
            JSONArray chats = readRows(db, "conversations", CHATS, "rowid", budget);
            String[] columns = Arrays.copyOf(MESSAGES, MESSAGES.length + 1);
            // Check the source row even for text-only exports. Resume IDs stay on the source device.
            columns[MESSAGES.length] = "role='assistant' AND status IN ('streaming','interrupted','stopped') "
                    + "AND resume_request_id<>'' AND image_generation=1 AND image_json IS NOT NULL AS pending_image";
            if (textOnly) {
                for (int i = 0; i < columns.length; i++) {
                    if (columns[i].equals("image_json") || columns[i].equals("document_json")) columns[i] = "NULL AS " + columns[i];
                    else if (columns[i].equals("image_generation")) columns[i] = "0 AS image_generation";
                }
            }
            JSONArray messages = readRows(db, "messages", columns, "ordinal", budget);
            JSONObject preferences = preferences(db);
            JSONObject root = new JSONObject().put("format", FORMAT).put("version", VERSION)
                    .put("conversations", chats).put("messages", messages)
                    .put("customInstructions", preferences.optString("customInstructions", ""))
                    .put("answerDetail", preferences.opt("answerDetail"));
            manifest = new Manifest(root);
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
        byte[] json = manifest.root.toString().getBytes(StandardCharsets.UTF_8);
        if (json.length > MAX_MANIFEST) throw tooLarge();
        long remaining = MAX_TOTAL - json.length;
        try (ZipOutputStream zip = new ZipOutputStream(new BufferedOutputStream(destination))) {
            zip.setLevel(Deflater.BEST_SPEED);
            zip.putNextEntry(new ZipEntry(MANIFEST));
            zip.write(json);
            zip.closeEntry();
            for (Asset asset : manifest.assets.values()) {
                File source = new File(files, asset.path);
                if (!source.isFile()) throw new Failure("本机有附件原件缺失。可改选「仅导出文字」保留聊天记录。");
                long length = source.length();
                asset.checkSize(length);
                if (length > remaining) throw tooLarge();
                asset.checkContent(source);
                zip.putNextEntry(new ZipEntry(asset.path));
                try (InputStream input = new FileInputStream(source)) {
                    if (copy(input, zip, length) != length) throw invalid();
                }
                zip.closeEntry();
                remaining -= length;
            }
        }
        return new JSONObject().put("conversations", manifest.chats.length()).put("messages", manifest.messages.length());
    }

    synchronized JSONObject prepareImport(InputStream source) throws Exception {
        clearPreview();
        if (!staging.isDirectory() && !staging.mkdirs()) throw new Failure("无法准备备份暂存空间。");
        File archive = new File(staging, "backup.zip");
        try {
            try (OutputStream out = new BufferedOutputStream(new FileOutputStream(archive))) {
                for (int expected : new int[]{'P', 'K', 3, 4}) {
                    if (source.read() != expected) throw invalid();
                    out.write(expected);
                }
                copy(source, out, MAX_PACKED - 4);
            }
            try (ZipFile zip = new ZipFile(archive)) {
                Manifest manifest = readManifest(zip);
                Set<String> newChats = newConversationIds(manifest);
                int messages = 0;
                for (int i = 0; i < manifest.messages.length(); i++) {
                    if (newChats.contains(manifest.messages.getJSONObject(i).getString("conversation_id"))) messages++;
                }
                previewId = UUID.randomUUID().toString();
                return new JSONObject().put("previewId", previewId).put("conversations", newChats.size())
                        .put("messages", messages).put("skipped", manifest.chats.length() - newChats.size());
            }
        } finally {
            if (previewId == null) clearPreview();
        }
    }

    synchronized JSONObject confirmImport(String id) throws Exception {
        if (previewId == null || !previewId.equals(id)) throw new Failure("导入预览已失效，请重新选择备份文件。");
        try (ZipFile zip = new ZipFile(new File(staging, "backup.zip"))) {
            return merge(zip, readManifest(zip));
        } finally {
            clearPreview();
        }
    }

    synchronized void discardImport(String id) {
        if (previewId != null && previewId.equals(id)) clearPreview();
    }

    synchronized void clearPreview() {
        previewId = null;
        deleteTree(staging);
    }

    private static Manifest readManifest(ZipFile zip) throws Exception {
        if (zip.size() > 2 * MAX_ROWS + 1) throw tooLarge();
        ZipEntry index = zip.getEntry(MANIFEST);
        if (index == null || index.getSize() < 1 || index.getSize() > MAX_MANIFEST) throw invalid();
        ByteArrayOutputStream json = new ByteArrayOutputStream();
        unpack(zip, index, json);
        Manifest manifest = new Manifest(new JSONObject(checkedJson(json.toString("UTF-8"))));
        verifyEntries(zip, manifest, index.getSize());
        return manifest;
    }

    private Set<String> newConversationIds(Manifest manifest) throws Exception {
        SQLiteDatabase db = database.getReadableDatabase();
        Set<String> existing = new HashSet<>();
        try (Cursor cursor = db.rawQuery("SELECT id FROM conversations", null)) {
            while (cursor.moveToNext()) existing.add(cursor.getString(0));
        }
        Set<String> newChats = new HashSet<>();
        for (int i = 0; i < manifest.chats.length(); i++) {
            String id = manifest.chats.getJSONObject(i).getString("id");
            if (!existing.contains(id)) newChats.add(id);
        }
        return newChats;
    }

    private JSONObject merge(ZipFile zip, Manifest manifest) throws Exception {
        SQLiteDatabase db = database.getWritableDatabase();
        Set<String> newChats = newConversationIds(manifest);

        // verifyEntries already checked all paths and sizes. Only materialize
        // files that will be imported, and validate them before changing history.
        Map<String, File> staged = new HashMap<>();
        for (Asset asset : manifest.assets.values()) {
            if (!newChats.contains(asset.conversationId)) continue;
            File target = new File(staging, Integer.toString(staged.size()) + ".data");
            try (OutputStream out = new BufferedOutputStream(new FileOutputStream(target))) {
                unpack(zip, zip.getEntry(asset.path), out);
            }
            asset.checkContent(target);
            staged.put(asset.path, target);
        }

        List<File> moved = new ArrayList<>();
        boolean committed = false;
        boolean instructionsRestored = false;
        int restoredMessages = 0;
        try {
            db.beginTransaction();
            try {
                for (int i = 0; i < manifest.chats.length(); i++) {
                    JSONObject row = manifest.chats.getJSONObject(i);
                    if (newChats.contains(row.getString("id"))) db.insertOrThrow("conversations", null, values(row, CHATS));
                }
                for (int i = 0; i < manifest.messages.length(); i++) {
                    JSONObject row = manifest.messages.getJSONObject(i);
                    if (!newChats.contains(row.getString("conversation_id"))) continue;
                    remapAttachment(row, staged, moved);
                    if ("streaming".equals(row.getString("status"))) row.put("status", "interrupted");
                    db.insertOrThrow("messages", null, values(row, MESSAGES));
                    restoredMessages++;
                }
                JSONObject preferences = preferences(db);
                if (preferences.optString("customInstructions", "").trim().isEmpty() && !manifest.instructions.isEmpty()) {
                    preferences.put("customInstructions", manifest.instructions);
                    instructionsRestored = true;
                }
                if (preferences.isNull("answerDetail") && manifest.answerDetail != null) {
                    preferences.put("answerDetail", manifest.answerDetail);
                    instructionsRestored = true;
                }
                if (instructionsRestored) {
                    db.execSQL("INSERT OR REPLACE INTO settings (key,value) VALUES ('preferences',?)",
                            new Object[]{preferences.toString()});
                }
                db.setTransactionSuccessful();
            } finally {
                db.endTransaction();
            }
            committed = true;
        } finally {
            if (!committed) for (File file : moved) file.delete();
        }
        return new JSONObject().put("conversations", newChats.size()).put("messages", restoredMessages)
                .put("skipped", manifest.chats.length() - newChats.size()).put("instructionsRestored", instructionsRestored);
    }

    private void remapAttachment(JSONObject row, Map<String, File> staged, List<File> moved) throws Exception {
        for (String column : new String[]{"image_json", "document_json"}) {
            if (row.isNull(column)) continue;
            JSONObject metadata = new JSONObject(row.getString(column));
            String originalId = metadata.getString("id");
            String newId = UUID.randomUUID().toString();
            for (Asset asset : assets(row, column, metadata)) {
                File target = new File(files, asset.path.replace(originalId, newId));
                File parent = target.getParentFile();
                if ((!parent.isDirectory() && !parent.mkdirs()) || target.exists() || !staged.get(asset.path).renameTo(target)) {
                    throw new Failure("无法保存恢复后的附件，请检查设备空间。");
                }
                moved.add(target);
            }
            metadata.put("id", newId);
            if ("document_json".equals(column)) metadata.remove("inputTokens");
            row.put(column, metadata.toString());
        }
    }

    private static void verifyEntries(ZipFile zip, Manifest manifest, long manifestSize) throws Exception {
        Set<String> names = new HashSet<>();
        long remaining = MAX_TOTAL - manifestSize;
        Enumeration<? extends ZipEntry> entries = zip.entries();
        while (entries.hasMoreElements()) {
            ZipEntry entry = entries.nextElement();
            String name = entry.getName();
            if (!names.add(name) || entry.isDirectory()) throw invalid();
            if (MANIFEST.equals(name)) continue;
            Asset asset = manifest.assets.get(name);
            if (asset == null) throw invalid();
            asset.checkSize(entry.getSize());
            if (entry.getSize() > remaining) throw tooLarge();
            remaining -= entry.getSize();
        }
        if (names.size() != manifest.assets.size() + 1) throw invalid();
    }

    private static final class Manifest {
        final JSONObject root;
        final JSONArray chats;
        final JSONArray messages;
        final String instructions;
        final String answerDetail;
        final Map<String, Asset> assets = new LinkedHashMap<>();

        Manifest(JSONObject root) throws Exception {
            this.root = root;
            if (!FORMAT.equals(root.opt("format")) || number(root, "version", 1_000) != VERSION) {
                throw new Failure("这份备份格式当前版本无法读取。");
            }
            instructions = text(root, "customInstructions", 1_000).trim();
            answerDetail = readAnswerDetail(root, "answerDetail");
            chats = root.getJSONArray("conversations");
            messages = root.getJSONArray("messages");
            if (chats.length() > MAX_ROWS || messages.length() > MAX_ROWS) throw tooLarge();
            Map<String, Boolean> nextUser = new HashMap<>();
            for (int i = 0; i < chats.length(); i++) {
                JSONObject row = chats.getJSONObject(i);
                String id = id(row, "id");
                if (nextUser.put(id, true) != null || !text(row, "model_key", 48).matches("[a-z][a-z0-9-]{0,47}")) throw invalid();
                text(row, "title", 160);
                timestamp(row, "created_at");
                timestamp(row, "updated_at");
                reasoning(row);
                if (row.isNull("custom_instructions")) row.put("custom_instructions", instructions);
                else text(row, "custom_instructions", 1_000);
                if (!row.has("answer_detail")) row.put("answer_detail", JSONObject.NULL);
                readAnswerDetail(row, "answer_detail");
                if (row.isNull("pinned_at")) row.put("pinned_at", JSONObject.NULL);
                else timestamp(row, "pinned_at");
            }
            Set<String> messageIds = new HashSet<>();
            Set<String> startedChats = new HashSet<>();
            for (int i = 0; i < messages.length(); i++) {
                JSONObject row = messages.getJSONObject(i);
                String chat = id(row, "conversation_id");
                Boolean user = nextUser.get(chat);
                if (user == null || !messageIds.add(id(row, "id")) ||
                        !(user ? "user" : "assistant").equals(text(row, "role", 9))) throw invalid();
                nextUser.put(chat, !user);
                if (!text(row, "status", 11).matches("streaming|completed|interrupted|stopped|failed")) throw invalid();
                String body = text(row, "text", 512 * 1024);
                optionalText(row, "error", 4096);
                timestamp(row, "created_at");
                reasoning(row);
                long generated = number(row, "image_generation", 1);
                if (!row.has("voice_reply")) row.put("voice_reply", 0);
                if (number(row, "voice_reply", 1) != 0 && user) throw invalid();
                String citations = optionalText(row, "citations_json", 131_072);
                if (citations != null) {
                    JSONArray entries = new JSONArray(checkedJson(citations));
                    for (int j = entries.length() - 1; j >= 0; j--) {
                        if (!validReference(entries.optJSONObject(j))) entries.remove(j);
                    }
                    row.put("citations_json", entries.length() == 0 ? JSONObject.NULL : entries.toString());
                }
                // A first question can carry up to 3,000 UTF-16 units of summary,
                // which may expand up to sixfold when JSON-escaped.
                boolean firstQuestion = user && startedChats.add(chat);
                String details = row.has("details_json") ? optionalText(row, "details_json", firstQuestion ? 24 * 1024 : 8192) : null;
                if (details == null) row.put("details_json", JSONObject.NULL);
                JSONObject metadata = details == null ? new JSONObject() : new JSONObject(checkedJson(details));
                if (metadata.has("handoff")) {
                    JSONObject handoff = metadata.optJSONObject("handoff");
                    if (!firstQuestion || handoff == null) throw invalid();
                    String title = text(handoff, "title", 80);
                    if (title.trim().isEmpty() || !title.matches("[^\\p{Cc}\\p{Zl}\\p{Zp}]+")
                            || text(handoff, "summary", 3_000).trim().isEmpty()) throw invalid();
                }
                if (details != null) {
                    metadata = cleanDetails(metadata, true);
                    row.put("details_json", metadata.length() == 0 ? JSONObject.NULL : metadata.toString());
                }
                String finish = row.has("finish_reason") ? optionalText(row, "finish_reason", 8) : null;
                if (finish == null) row.put("finish_reason", JSONObject.NULL);
                else if (!finish.equals("stop") && !finish.equals("length")) throw invalid();
                String image = optionalText(row, "image_json", 4096);
                if (!user && image != null && generated == 1 && !validImageBoundary(metadata, body)) {
                    row.put("details_json", metadata.put("imageAt", 0).toString());
                }
                String document = optionalText(row, "document_json", 4096);
                if ((image != null && document != null) || (!user && document != null) || (user && generated != 0)
                        || (!user && image != null && generated != 1)) throw invalid();
                if (image != null) add(assets(row, "image_json", new JSONObject(checkedJson(image))));
                if (document != null) add(assets(row, "document_json", new JSONObject(checkedJson(document))));
            }
            if (nextUser.containsValue(false)) throw invalid();
        }

        private void add(List<Asset> items) throws IOException {
            for (Asset asset : items) if (assets.put(asset.path, asset) != null) throw invalid();
        }
    }

    private static List<Asset> assets(JSONObject row, String column, JSONObject metadata) throws Exception {
        String chat = row.getString("conversation_id");
        String id = id(metadata, "id");
        String mime = text(metadata, "mimeType", 32);
        text(metadata, "name", 200);
        long size = number(metadata, "size", 20 * MIB);
        if (size == 0) throw invalid();
        if ("document_json".equals(column)) {
            String extension;
            switch (mime) {
                case "application/pdf": extension = "pdf"; break;
                case "text/plain": extension = "txt"; break;
                case "text/csv": extension = "csv"; break;
                case "text/markdown": extension = "md"; break;
                default: throw invalid();
            }
            return java.util.Collections.singletonList(new Asset("chat-documents/" + id + "." + extension, chat, mime, size, 20 * MIB, null));
        }
        if (!mime.matches("image/(jpeg|png|webp)")) throw invalid();
        String hash = text(metadata, "sha256", 64);
        if (!hash.matches("[0-9a-f]{64}")) throw invalid();
        String base = "chat-images/" + id;
        List<Asset> items = new ArrayList<>(2);
        boolean generated = row.getInt("image_generation") == 1;
        if (generated && !"image/jpeg".equals(mime)) throw invalid();
        if (!generated) items.add(new Asset(base + ".original", chat, mime, size, 20 * MIB, hash));
        items.add(new Asset(base + ".jpg", chat, "image/jpeg", generated ? size : -1, 2 * MIB, generated ? hash : null));
        return items;
    }

    private static final class Asset {
        final String path;
        final String conversationId;
        final String mime;
        final long size;
        final long limit;
        final String hash;

        Asset(String path, String conversationId, String mime, long size, long limit, String hash) {
            this.path = path;
            this.conversationId = conversationId;
            this.mime = mime;
            this.size = size;
            this.limit = limit;
            this.hash = hash;
        }

        void checkSize(long actual) throws IOException {
            if (actual < 1 || actual > limit || (size != -1 && actual != size)) throw invalid();
        }

        void checkContent(File file) throws Exception {
            if (mime.startsWith("image/")) {
                BitmapFactory.Options bounds = new BitmapFactory.Options();
                bounds.inJustDecodeBounds = true;
                BitmapFactory.decodeFile(file.getAbsolutePath(), bounds);
                if (!mime.equals(bounds.outMimeType) || bounds.outWidth < 1 || bounds.outHeight < 1 ||
                        (long) bounds.outWidth * bounds.outHeight > 48_000_000 ||
                        (path.endsWith(".jpg") && Math.max(bounds.outWidth, bounds.outHeight) > 1536)) throw invalid();
            }
            if ("application/pdf".equals(mime)) {
                try (InputStream input = new FileInputStream(file)) {
                    for (byte expected : "%PDF-".getBytes(StandardCharsets.US_ASCII)) if (input.read() != expected) throw invalid();
                }
            }
            if (mime.startsWith("text/")) {
                try (InputStreamReader reader = new InputStreamReader(new FileInputStream(file), StandardCharsets.UTF_8.newDecoder())) {
                    char[] buffer = new char[8192];
                    while (reader.read(buffer) != -1) { /* Validate without keeping a second copy. */ }
                }
            }
            if (hash != null) {
                MessageDigest digest = MessageDigest.getInstance("SHA-256");
                try (InputStream input = new FileInputStream(file)) {
                    byte[] buffer = new byte[64 * 1024];
                    for (int count; (count = input.read(buffer)) != -1; ) digest.update(buffer, 0, count);
                }
                StringBuilder hex = new StringBuilder(64);
                for (byte value : digest.digest()) {
                    hex.append(Character.forDigit((value >>> 4) & 15, 16)).append(Character.forDigit(value & 15, 16));
                }
                if (!hash.contentEquals(hex)) throw invalid();
            }
        }
    }

    private static boolean validImageBoundary(JSONObject metadata, String body) {
        Object value = metadata.opt("imageAt");
        if (!(value instanceof Integer) && !(value instanceof Long)) return false;
        long offset = ((Number) value).longValue();
        return offset >= 0 && offset <= body.length()
                && (offset == 0 || !Character.isHighSurrogate(body.charAt((int) offset - 1)));
    }

    private static void snapshotDeliveredImage(JSONObject row) throws Exception {
        // Only a recorded image_ready boundary proves delivery. Legacy images acquire
        // a default position later, during manifest validation, never for this check.
        if (row.isNull("details_json")) return;
        JSONObject details = new JSONObject(checkedJson(row.getString("details_json")));
        if (!validImageBoundary(details, row.getString("text"))) return;
        row.put("status", "completed");
        row.put("error", JSONObject.NULL);
        row.put("details_json", details.put("followupIncomplete", true).toString());
    }

    private static JSONArray readRows(SQLiteDatabase db, String table, String[] columns, String order, long[] budget) throws Exception {
        JSONArray rows = new JSONArray();
        try (Cursor cursor = db.query(table, columns, null, null, null, null, order)) {
            int pendingImage = cursor.getColumnIndex("pending_image");
            while (cursor.moveToNext()) {
                JSONObject row = new JSONObject();
                for (int i = 0; i < columns.length; i++) {
                    if (i == pendingImage) continue;
                    Object value = cursor.isNull(i) ? JSONObject.NULL
                            : cursor.getType(i) == Cursor.FIELD_TYPE_INTEGER ? cursor.getLong(i) : cursor.getString(i);
                    row.put(cursor.getColumnName(i), value);
                }
                if (pendingImage >= 0 && cursor.getInt(pendingImage) == 1) snapshotDeliveredImage(row);
                budget[0] -= row.toString().getBytes(StandardCharsets.UTF_8).length + 1L;
                if (budget[0] < 0 || rows.length() >= MAX_ROWS) throw tooLarge();
                rows.put(row);
            }
        }
        return rows;
    }

    private static ContentValues values(JSONObject row, String[] columns) throws Exception {
        ContentValues values = new ContentValues();
        for (String column : columns) {
            Object value = row.get(column);
            if (value == JSONObject.NULL) values.putNull(column);
            else if (value instanceof Number) values.put(column, ((Number) value).longValue());
            else values.put(column, (String) value);
        }
        return values;
    }

    private static JSONObject preferences(SQLiteDatabase db) throws Exception {
        try (Cursor cursor = db.rawQuery("SELECT value FROM settings WHERE key='preferences'", null)) {
            return cursor.moveToFirst() ? new JSONObject(checkedJson(cursor.getString(0))) : new JSONObject();
        }
    }

    // Bound the tree before Android's recursive JSONObject parser runs.
    // Some columns are themselves JSON encoded inside the manifest.
    static String checkedJson(String source) throws IOException {
        int depth = 0, tokens = 0;
        try (JsonReader reader = new JsonReader(new StringReader(source))) {
            while (reader.peek() != JsonToken.END_DOCUMENT) {
                if (++tokens > 1_200_000) throw tooLarge();
                switch (reader.peek()) {
                    case BEGIN_ARRAY: reader.beginArray(); depth++; break;
                    case BEGIN_OBJECT: reader.beginObject(); depth++; break;
                    case END_ARRAY: reader.endArray(); depth--; break;
                    case END_OBJECT: reader.endObject(); depth--; break;
                    case NAME: reader.nextName(); break;
                    default: reader.skipValue();
                }
                if (depth > 32) throw invalid();
            }
        }
        return source;
    }

    private static boolean webLink(JSONObject entry, String key, boolean image) {
        Object value = entry.opt(key);
        if (!(value instanceof String) || ((String) value).length() > (image ? 4096 : 2048)) return false;
        Uri url = Uri.parse((String) value);
        return ("https".equals(url.getScheme()) || !image && "http".equals(url.getScheme()))
                && url.getUserInfo() == null && url.getHost() != null && !url.getHost().isEmpty();
    }

    private static boolean validReference(JSONObject entry) {
        if (entry == null) return false;
        if (entry.has("webImageEdit")) {
            if (entry.isNull("webImageEdit")) return true;
            JSONObject edit = entry.optJSONObject("webImageEdit");
            entry = edit == null ? null : edit.optJSONObject("image");
            if (entry == null) return false;
        } else if (entry.has("url")) {
            return webLink(entry, "url", false);
        }
        return webLink(entry, "imageUrl", true) && webLink(entry, "sourceUrl", true)
                && (!entry.has("thumbnailUrl") || webLink(entry, "thumbnailUrl", true));
    }

    private static JSONObject cleanDetails(JSONObject input, boolean top) throws Exception {
        JSONObject result = new JSONObject();
        if (input.opt("requestId") instanceof String && input.getString("requestId").matches(UUID_PATTERN)) {
            result.put("requestId", input.getString("requestId"));
        }
        if (input.opt("code") instanceof String && input.getString("code").matches("[A-Z][A-Z0-9_]{0,63}")) {
            result.put("code", input.getString("code"));
        }
        JSONObject usage = input.optJSONObject("usage");
        if (usage != null) {
            JSONObject clean = new JSONObject();
            for (String name : new String[]{"inputTokens", "outputTokens", "cachedInputTokens", "cacheWriteInputTokens"}) {
                Object value = usage.opt(name);
                if ((value instanceof Integer || value instanceof Long) && usage.getLong(name) >= 0) clean.put(name, value);
            }
            if (clean.has("inputTokens") && clean.has("outputTokens")) result.put("usage", clean);
        }
        if (!top) return result;
        JSONObject attempt = input.optJSONObject("failedAttempt");
        if (attempt != null) result.put("failedAttempt", cleanDetails(attempt, false));
        JSONObject handoff = input.optJSONObject("handoff");
        if (handoff != null) result.put("handoff", new JSONObject()
                .put("title", handoff.getString("title")).put("summary", handoff.getString("summary")));
        for (String name : new String[]{"continued", "googleSearch", "followupIncomplete"}) {
            if (Boolean.TRUE.equals(input.opt(name))) result.put(name, true);
        }
        Object at = input.opt("imageAt");
        if ((at instanceof Integer || at instanceof Long) && input.getLong("imageAt") >= 0) result.put("imageAt", at);
        return result;
    }

    private static String id(JSONObject object, String key) throws Exception {
        String id = text(object, key, 36);
        if (!id.matches(UUID_PATTERN)) throw invalid();
        return id;
    }

    private static String text(JSONObject object, String key, int max) throws Exception {
        Object value = object.get(key);
        if (!(value instanceof String) || ((String) value).length() > max) throw invalid();
        return (String) value;
    }

    private static String optionalText(JSONObject object, String key, int max) throws Exception {
        return object.has(key) && object.isNull(key) ? null : text(object, key, max);
    }

    private static long number(JSONObject object, String key, long max) throws Exception {
        Object value = object.get(key);
        if (!(value instanceof Integer) && !(value instanceof Long)) throw invalid();
        long count = ((Number) value).longValue();
        if (count < 0 || count > max) throw invalid();
        return count;
    }

    private static void timestamp(JSONObject row, String key) throws Exception {
        number(row, key, 8_640_000_000_000_000L);
    }

    private static void reasoning(JSONObject row) throws Exception {
        String effort = optionalText(row, "reasoning_effort", 7);
        if (effort != null && !effort.matches("default|low|medium|high|xhigh|max")) throw invalid();
    }

    private static String readAnswerDetail(JSONObject object, String key) throws Exception {
        if (object.isNull(key)) return null;
        String detail = text(object, key, 8);
        if (!detail.equals("brief") && !detail.equals("detailed")) throw invalid();
        return detail;
    }

    private static void unpack(ZipFile zip, ZipEntry entry, OutputStream out) throws IOException {
        try (CheckedInputStream input = new CheckedInputStream(new BufferedInputStream(zip.getInputStream(entry)), new CRC32())) {
            if (copy(input, out, entry.getSize()) != entry.getSize() || input.getChecksum().getValue() != entry.getCrc()) throw invalid();
        }
    }

    private static long copy(InputStream input, OutputStream out, long maximum) throws IOException {
        byte[] buffer = new byte[64 * 1024];
        long total = 0;
        for (int count; (count = input.read(buffer)) != -1; ) {
            total += count;
            if (total > maximum) throw tooLarge();
            out.write(buffer, 0, count);
        }
        return total;
    }

    private static void deleteTree(File file) {
        File[] children = file.listFiles();
        if (children != null) for (File child : children) deleteTree(child);
        file.delete();
    }

    private static Failure invalid() {
        return new Failure("备份内容不完整或格式有误。");
    }

    private static Failure tooLarge() {
        return new Failure("备份超出当前版本的大小或条目限制。");
    }
}
