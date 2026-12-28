package party.kuroneko.chat;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteConstraintException;
import android.database.sqlite.SQLiteDatabase;
import android.graphics.Bitmap;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.UUID;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class ChatBackupTest {
    private static final String SOURCE_CHAT = "01300000-0000-4000-8000-000000000001";
    private static final String LOCAL_CHAT = "01300000-0000-4000-8000-000000000002";
    private static final String FIRST_MESSAGE = "01300000-0000-4000-8000-000000000003";
    private static final String ATTACHMENT = "01300000-0000-4000-8000-000000000004";
    private static final String CONTENT = "Subject of this attachment.";
    private static final String CUSTOM = "用主持人的语气回复。";
    private static final String SNAPSHOT = "用简单的话回答。";

    private final Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
    private final String namespace = "backup-test-" + UUID.randomUUID();
    private final File root = new File(context.getCacheDir(), namespace);
    private final File original = new File(root, "source-files");
    private final File destination = new File(root, "destination-files");
    private final LocalDatabase source = new LocalDatabase(context, namespace + "-source.db");
    private final LocalDatabase target = new LocalDatabase(context, namespace + "-target.db");

    @After
    public void removeFixtures() {
        source.close();
        target.close();
        context.deleteDatabase(namespace + "-source.db");
        context.deleteDatabase(namespace + "-target.db");
        delete(root);
    }

    @Test
    public void importRestoresBytesAndIsIdempotent() throws Exception {
        byte[] archive = exportFixture(SNAPSHOT);
        ChatBackup targetBackup = new ChatBackup(target, destination, root);
        JSONObject first = restore(targetBackup, archive);
        assertEquals(1, first.getInt("conversations"));
        assertEquals(2, first.getInt("messages"));
        assertTrue(first.getBoolean("instructionsRestored"));
        SQLiteDatabase db = target.getReadableDatabase();
        JSONObject metadata = new JSONObject(value(db, "SELECT document_json FROM messages WHERE role='user'"));
        assertNotEquals(ATTACHMENT, metadata.getString("id"));
        assertTrue(!metadata.has("inputTokens"));
        File saved = new File(destination, "chat-documents/" + metadata.getString("id") + ".txt");
        try (FileInputStream input = new FileInputStream(saved)) {
            byte[] bytes = new byte[CONTENT.length()];
            assertEquals(bytes.length, input.read(bytes));
            assertEquals(-1, input.read());
            assertEquals(CONTENT, new String(bytes, StandardCharsets.UTF_8));
        }
        assertEquals(CUSTOM, new JSONObject(value(db, "SELECT value FROM settings")).getString("customInstructions"));
        assertEquals(SNAPSHOT, value(db, "SELECT custom_instructions FROM conversations"));
        assertEquals("1", value(db, "SELECT voice_reply FROM messages WHERE role='assistant'"));

        JSONObject second = restore(targetBackup, archive);
        assertEquals(0, second.getInt("conversations"));
        assertEquals(1, second.getInt("skipped"));
        assertEquals("2", value(db, "SELECT COUNT(*) FROM messages"));
    }

    private JSONObject generatedImage() throws Exception {
        File images = new File(original, "chat-images");
        assertTrue(images.isDirectory() || images.mkdirs());
        Bitmap bitmap = Bitmap.createBitmap(864, 1536, Bitmap.Config.ARGB_8888);
        ByteArrayOutputStream jpeg = new ByteArrayOutputStream();
        assertTrue(bitmap.compress(Bitmap.CompressFormat.JPEG, 85, jpeg));
        bitmap.recycle();
        byte[] bytes = jpeg.toByteArray();
        StringBuilder hash = new StringBuilder();
        for (byte octet : MessageDigest.getInstance("SHA-256").digest(bytes)) {
            hash.append(String.format("%02x", octet & 255));
        }
        String imageId = UUID.randomUUID().toString();
        try (FileOutputStream output = new FileOutputStream(new File(images, imageId + ".jpg"))) {
            output.write(bytes);
        }
        return new JSONObject().put("id", imageId).put("name", "壁纸").put("mimeType", "image/jpeg")
                .put("size", bytes.length).put("sha256", hash.toString());
    }

    @Test
    public void backupKeepsImagePositionsAndNormalizesEarlierImages() throws Exception {
        SQLiteDatabase db = source.getWritableDatabase();
        addChat(db, SOURCE_CHAT);
        for (int turn = 0; turn < 2; turn++) {
            JSONObject image = generatedImage();
            addMessage(db, SOURCE_CHAT, UUID.randomUUID().toString(), "user", null);
            String id = UUID.randomUUID().toString();
            addMessage(db, SOURCE_CHAT, id, "assistant", null);
            JSONObject details = new JSONObject().put("requestId", UUID.randomUUID().toString());
            if (turn == 1) details.put("imageAt", 2).put("followupIncomplete", true);
            db.execSQL("UPDATE messages SET text=?,image_json=?,image_generation=1,details_json=? WHERE id=?",
                    new Object[]{"图前图后", image.toString(), details.toString(), id});
        }
        ByteArrayOutputStream archive = new ByteArrayOutputStream();
        new ChatBackup(source, original, root).exportTo(archive, false);
        restore(new ChatBackup(target, destination, root), archive.toByteArray());
        try (Cursor rows = target.getReadableDatabase().rawQuery(
                "SELECT text,details_json FROM messages WHERE role='assistant' ORDER BY ordinal", null)) {
            assertTrue(rows.moveToFirst());
            assertEquals(0, new JSONObject(rows.getString(1)).getInt("imageAt"));
            assertTrue(rows.moveToNext());
            assertEquals("图前图后", rows.getString(0));
            JSONObject details = new JSONObject(rows.getString(1));
            assertEquals(2, details.getInt("imageAt"));
            assertTrue(details.getBoolean("followupIncomplete"));
        }
    }

    @Test
    public void deliveredImageRemainsUsableWhenReviewCannotResumeOnAnotherDevice() throws Exception {
        SQLiteDatabase db = source.getWritableDatabase();
        addChat(db, SOURCE_CHAT);
        String pending = UUID.randomUUID().toString();
        String body = "图前😺图后";
        String details = new JSONObject().put("imageAt", 4).put("requestId", pending).toString();
        addMessage(db, SOURCE_CHAT, FIRST_MESSAGE, "user", null);
        addMessage(db, SOURCE_CHAT, UUID.randomUUID().toString(), "assistant", null);
        db.execSQL("UPDATE messages SET text=?, image_json=?, image_generation=1, details_json=?, "
                        + "status='interrupted', error='等待补收', resume_request_id=? WHERE role='assistant'",
                new Object[]{body, generatedImage().toString(), details, pending});

        SQLiteDatabase restored = target.getWritableDatabase();
        for (boolean textOnly : new boolean[]{false, true}) {
            ByteArrayOutputStream archive = new ByteArrayOutputStream();
            new ChatBackup(source, original, root).exportTo(archive, textOnly);
            restore(new ChatBackup(target, destination, root), archive.toByteArray());
            try (Cursor row = restored.rawQuery("SELECT text,status,error,resume_request_id,details_json,image_json,image_generation "
                    + "FROM messages WHERE role='assistant'", null)) {
                assertTrue(row.moveToFirst());
                assertEquals(body, row.getString(0));
                assertEquals("completed", row.getString(1));
                assertTrue(row.isNull(2));
                assertTrue(row.isNull(3));
                JSONObject meta = new JSONObject(row.getString(4));
                assertEquals(4, meta.getInt("imageAt"));
                assertTrue(meta.getBoolean("followupIncomplete"));
                assertEquals(textOnly, row.isNull(5));
                assertEquals(textOnly ? 0 : 1, row.getInt(6));
            }
            restored.execSQL("DELETE FROM conversations WHERE id=?", new Object[]{SOURCE_CHAT});
        }
        assertEquals(pending, value(db, "SELECT resume_request_id FROM messages WHERE status='interrupted' AND error='等待补收'"));
        assertEquals(details, value(db, "SELECT details_json FROM messages WHERE role='assistant'"));
    }

    @Test
    public void onlyOriginalDeliveryMarkersCanCompleteAPendingImage() throws Exception {
        SQLiteDatabase db = source.getWritableDatabase();
        addChat(db, SOURCE_CHAT);
        String body = "😺图后";
        addImageReply(db, body, "streaming", 0, true, true);
        addImageReply(db, body, "interrupted", body.length(), true, true);
        addImageReply(db, body, "interrupted", null, true, true);
        addImageReply(db, body, "interrupted", 1, true, true); // inside the emoji
        addImageReply(db, body, "interrupted", -1, true, true);
        addImageReply(db, body, "interrupted", 100, true, true);
        addImageReply(db, body, "interrupted", 0, false, true);
        addImageReply(db, body, "interrupted", 0, true, false);
        addImageReply(db, body, "failed", 0, true, true);
        ByteArrayOutputStream archive = new ByteArrayOutputStream();
        new ChatBackup(source, original, root).exportTo(archive, false);
        restore(new ChatBackup(target, destination, root), archive.toByteArray());
        try (Cursor rows = target.getReadableDatabase().rawQuery(
                "SELECT status,error,details_json FROM messages WHERE role='assistant' ORDER BY ordinal", null)) {
            assertImageReply(rows, "completed", 0);
            assertImageReply(rows, "completed", body.length());
            for (int i = 0; i < 6; i++) assertImageReply(rows, "interrupted", 0);
            assertImageReply(rows, "failed", 0);
        }
    }

    private void addImageReply(SQLiteDatabase db, String body, String status, Integer at, boolean pending, boolean saved) throws Exception {
        addMessage(db, SOURCE_CHAT, UUID.randomUUID().toString(), "user", null);
        String id = UUID.randomUUID().toString();
        addMessage(db, SOURCE_CHAT, id, "assistant", null);
        db.execSQL("UPDATE messages SET text=?, image_json=?, image_generation=1, details_json=?, "
                        + "status=?, error='未完成', resume_request_id=? WHERE id=?",
                new Object[]{body, saved ? generatedImage().toString() : null, new JSONObject().put("imageAt", at).toString(),
                        status, pending ? UUID.randomUUID().toString() : null, id});
    }

    private static void assertImageReply(Cursor rows, String status, int at) throws Exception {
        assertTrue(rows.moveToNext());
        assertEquals(status, rows.getString(0));
        assertEquals("completed".equals(status), rows.isNull(1));
        JSONObject meta = new JSONObject(rows.getString(2));
        assertEquals(at, meta.getInt("imageAt"));
        assertEquals("completed".equals(status), meta.optBoolean("followupIncomplete"));
    }

    @Test
    public void interruptedEditRetainsOriginalAndPromptBeforeImageIsSaved() throws Exception {
        assertTrue(root.mkdirs());
        SQLiteDatabase db = source.getWritableDatabase();
        addChat(db, SOURCE_CHAT);
        addMessage(db, SOURCE_CHAT, FIRST_MESSAGE, "user", null);
        addMessage(db, SOURCE_CHAT, UUID.randomUUID().toString(), "assistant", null);
        JSONObject image = new JSONObject().put("imageUrl", "https://photos.example.org/cat.jpg")
                .put("sourceUrl", "https://example.org/cats");
        JSONObject recipe = new JSONObject().put("image", image).put("prompt", "保留背景，让猫吐舌头。");
        String references = new JSONArray().put(new JSONObject().put("webImageEdit", recipe)).toString();
        db.execSQL("UPDATE messages SET status='streaming',citations_json=? WHERE role='assistant'", new Object[]{references});
        ByteArrayOutputStream archive = new ByteArrayOutputStream();
        new ChatBackup(source, original, root).exportTo(archive, false);
        restore(new ChatBackup(target, destination, root), archive.toByteArray());
        SQLiteDatabase restored = target.getReadableDatabase();
        assertEquals(references, value(restored, "SELECT citations_json FROM messages WHERE role='assistant'"));
        assertEquals("interrupted", value(restored, "SELECT status FROM messages WHERE role='assistant'"));
    }

    @Test
    public void importPreservesAnEmptyConversationPreference() throws Exception {
        byte[] archive = exportFixture("");
        restore(new ChatBackup(target, destination, root), archive);
        assertEquals("", value(target.getReadableDatabase(), "SELECT custom_instructions FROM conversations"));
    }

    @Test
    public void importUsesBackupPreferenceWhenConversationSnapshotIsMissing() throws Exception {
        byte[] archive = exportFixture(null);
        restore(new ChatBackup(target, destination, root), archive);
        assertEquals(CUSTOM, value(target.getReadableDatabase(), "SELECT custom_instructions FROM conversations"));
    }

    @Test
    public void pinsAndAnswerDetailRoundTripIndependentlyOfLocalPreferences() throws Exception {
        assertTrue(root.mkdirs());
        SQLiteDatabase db = source.getWritableDatabase();
        addChat(db, SOURCE_CHAT);
        db.execSQL("UPDATE conversations SET answer_detail='brief', pinned_at=1796100999000");
        addChat(db, LOCAL_CHAT);
        JSONObject preferences = new JSONObject().put("customInstructions", CUSTOM).put("answerDetail", "detailed");
        db.execSQL("INSERT INTO settings (key,value) VALUES ('preferences',?)", new Object[]{preferences.toString()});
        ByteArrayOutputStream archive = new ByteArrayOutputStream();
        new ChatBackup(source, original, root).exportTo(archive, false);

        SQLiteDatabase restored = target.getWritableDatabase();
        JSONObject local = new JSONObject().put("customInstructions", SNAPSHOT);
        restored.execSQL("INSERT INTO settings (key,value) VALUES ('preferences',?)", new Object[]{local.toString()});
        ChatBackup backup = new ChatBackup(target, destination, root);
        assertTrue(restore(backup, archive.toByteArray()).getBoolean("instructionsRestored"));
        assertEquals("1", value(restored, "SELECT COUNT(answer_detail) FROM conversations"));
        assertEquals("brief", value(restored, "SELECT answer_detail FROM conversations WHERE pinned_at=1796100999000"));
        assertEquals("1", value(restored, "SELECT COUNT(pinned_at) FROM conversations"));
        JSONObject merged = new JSONObject(value(restored, "SELECT value FROM settings"));
        assertEquals(SNAPSHOT, merged.getString("customInstructions"));
        assertEquals("detailed", merged.getString("answerDetail"));
        merged.put("answerDetail", "brief");
        restored.execSQL("UPDATE settings SET value=? WHERE key='preferences'", new Object[]{merged.toString()});
        assertTrue(!restore(backup, archive.toByteArray()).getBoolean("instructionsRestored"));
        assertEquals("brief", new JSONObject(value(restored, "SELECT value FROM settings")).getString("answerDetail"));
    }

    @Test
    public void upgradeFromVersionTwelvePreservesOldChatsWithoutPinOrAnswerDetail() {
        try (SQLiteDatabase old = context.openOrCreateDatabase(namespace + "-target.db", Context.MODE_PRIVATE, null)) {
            old.execSQL("CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, model_key TEXT NOT NULL, "
                    + "created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, reasoning_effort TEXT, custom_instructions TEXT)");
            addChat(old, LOCAL_CHAT);
            old.execSQL("UPDATE conversations SET custom_instructions=?", new Object[]{SNAPSHOT});
            old.setVersion(12);
        }
        SQLiteDatabase db = target.getWritableDatabase();
        assertEquals(SNAPSHOT, value(db, "SELECT custom_instructions FROM conversations WHERE answer_detail IS NULL AND pinned_at IS NULL"));
    }

    @Test
    public void backupPreservesEscapedSummaryOnlyOnTheFirstQuestion() throws Exception {
        assertTrue(root.mkdirs());
        SQLiteDatabase db = source.getWritableDatabase();
        addChat(db, SOURCE_CHAT);
        addMessage(db, SOURCE_CHAT, FIRST_MESSAGE, "user", null);
        addMessage(db, SOURCE_CHAT, UUID.randomUUID().toString(), "assistant", null);
        String summary = "甲" + new String(new char[2998]) + "乙";
        JSONObject handoff = new JSONObject().put("title", "原对话").put("summary", summary);
        String details = new JSONObject().put("handoff", handoff).toString();
        assertTrue(details.length() > 8192);
        db.execSQL("UPDATE messages SET details_json=? WHERE id=?", new Object[]{details, FIRST_MESSAGE});
        ChatBackup backup = new ChatBackup(source, original, root);
        SQLiteDatabase restored = target.getWritableDatabase();
        for (boolean textOnly : new boolean[]{false, true}) {
            ByteArrayOutputStream archive = new ByteArrayOutputStream();
            backup.exportTo(archive, textOnly);
            restore(new ChatBackup(target, destination, root), archive.toByteArray());
            assertEquals(details, value(restored, "SELECT details_json FROM messages WHERE role='user'"));
            assertEquals("1", value(restored, "SELECT COUNT(details_json) FROM messages"));
            restored.execSQL("DELETE FROM conversations WHERE id=?", new Object[]{SOURCE_CHAT});
        }
        String later = UUID.randomUUID().toString();
        addMessage(db, SOURCE_CHAT, later, "user", null);
        addMessage(db, SOURCE_CHAT, UUID.randomUUID().toString(), "assistant", null);
        String duplicate = new JSONObject().put("handoff", handoff.put("summary", "重复摘要")).toString();
        db.execSQL("UPDATE messages SET details_json=? WHERE id=?", new Object[]{duplicate, later});
        assertThrows(ChatBackup.Failure.class, () -> backup.exportTo(new ByteArrayOutputStream(), false));
    }

    @Test
    public void conflictRollsBackRowsAndRemappedFiles() throws Exception {
        byte[] archive = exportFixture(SNAPSHOT);
        SQLiteDatabase db = target.getWritableDatabase();
        addChat(db, LOCAL_CHAT);
        addMessage(db, LOCAL_CHAT, FIRST_MESSAGE, "user", null);
        addMessage(db, LOCAL_CHAT, UUID.randomUUID().toString(), "assistant", null);
        ChatBackup targetBackup = new ChatBackup(target, destination, root);

        assertThrows(SQLiteConstraintException.class, () -> restore(targetBackup, archive));
        assertEquals(LOCAL_CHAT, value(db, "SELECT id FROM conversations"));
        assertEquals("1", value(db, "SELECT COUNT(*) FROM conversations"));
        assertEquals("2", value(db, "SELECT COUNT(*) FROM messages"));
        assertEquals("0", value(db, "SELECT COUNT(*) FROM settings"));
        assertEquals(0, new File(destination, "chat-documents").list().length);
    }

    @Test
    public void previewCanBeCancelledAndNeverWritesHistory() throws Exception {
        byte[] archive = exportFixture(SNAPSHOT);
        ChatBackup backup = new ChatBackup(target, destination, root);
        JSONObject preview = backup.prepareImport(new ByteArrayInputStream(archive));
        assertEquals(1, preview.getInt("conversations"));
        assertEquals(2, preview.getInt("messages"));
        assertEquals(0, preview.getInt("skipped"));
        String id = preview.getString("previewId");
        backup.discardImport(id);
        assertThrows(ChatBackup.Failure.class, () -> backup.confirmImport(id));
        assertEquals("0", value(target.getReadableDatabase(), "SELECT COUNT(*) FROM conversations"));
        assertEquals("0", value(target.getReadableDatabase(), "SELECT COUNT(*) FROM settings"));

        restore(backup, archive);
        JSONObject repeat = backup.prepareImport(new ByteArrayInputStream(archive));
        assertEquals(0, repeat.getInt("conversations"));
        assertEquals(0, repeat.getInt("messages"));
        assertEquals(1, repeat.getInt("skipped"));
        backup.discardImport(repeat.getString("previewId"));
    }

    @Test
    public void textOnlyBackupWorksWithMissingOriginal() throws Exception {
        exportFixture(SNAPSHOT);
        assertTrue(new File(original, "chat-documents/" + ATTACHMENT + ".txt").delete());
        ChatBackup backup = new ChatBackup(source, original, root);
        assertThrows(ChatBackup.Failure.class, () -> backup.exportTo(new ByteArrayOutputStream(), false));
        ByteArrayOutputStream archive = new ByteArrayOutputStream();
        backup.exportTo(archive, true);
        restore(new ChatBackup(target, destination, root), archive.toByteArray());
        SQLiteDatabase db = target.getReadableDatabase();
        assertEquals("Example", value(db, "SELECT text FROM messages WHERE role='user'"));
        assertEquals("0", value(db, "SELECT COUNT(document_json) FROM messages"));
    }

    @Test
    public void earlierVersionOneArchiveOmitsOptionalReplyFields() throws Exception {
        assertTrue(root.mkdirs());
        JSONObject chat = new JSONObject().put("id", SOURCE_CHAT).put("model_key", "mock").put("title", "旧对话")
                .put("created_at", 1).put("updated_at", 1).put("reasoning_effort", JSONObject.NULL);
        JSONObject user = new JSONObject().put("id", FIRST_MESSAGE).put("conversation_id", SOURCE_CHAT)
                .put("role", "user").put("text", "问题").put("status", "completed").put("created_at", 1)
                .put("image_generation", 0);
        for (String key : new String[]{"reasoning_effort", "image_json", "document_json", "citations_json", "error"}) {
            user.put(key, JSONObject.NULL);
        }
        JSONObject reply = new JSONObject(user.toString()).put("id", UUID.randomUUID().toString())
                .put("role", "assistant").put("text", "回答");
        JSONObject manifest = new JSONObject().put("format", "kuroneko-chat").put("version", 1).put("customInstructions", "")
                .put("conversations", new JSONArray().put(chat)).put("messages", new JSONArray().put(user).put(reply));
        ByteArrayOutputStream archive = new ByteArrayOutputStream();
        try (ZipOutputStream zip = new ZipOutputStream(archive)) {
            zip.putNextEntry(new ZipEntry("manifest.json"));
            zip.write(manifest.toString().getBytes(StandardCharsets.UTF_8));
            zip.closeEntry();
        }
        assertEquals(2, restore(new ChatBackup(target, destination, root), archive.toByteArray()).getInt("messages"));
        assertEquals("0", value(target.getReadableDatabase(), "SELECT COUNT(answer_detail) + COUNT(pinned_at) FROM conversations"));
        assertEquals("0", value(target.getReadableDatabase(), "SELECT COUNT(details_json) + COUNT(finish_reason) FROM messages"));
        assertEquals("0", value(target.getReadableDatabase(), "SELECT SUM(voice_reply) FROM messages"));
    }

    @Test
    public void rejectsInvalidArchiveHeaderAndExcessiveNestingBeforeImport() throws Exception {
        ChatBackup backup = new ChatBackup(target, destination, root);
        ByteArrayInputStream wrong = new ByteArrayInputStream(new byte[128]);
        assertThrows(ChatBackup.Failure.class, () -> backup.prepareImport(wrong));
        assertTrue(wrong.available() > 0);
        String nested = new String(new char[33]).replace('\0', '[') + new String(new char[33]).replace('\0', ']');
        assertThrows(ChatBackup.Failure.class, () -> ChatBackup.checkedJson(nested));
        String valid = new JSONObject().put("text", nested).toString();
        assertEquals(valid, ChatBackup.checkedJson(valid));
    }

    @Test
    public void restoresKnownDiagnosticsAndWebReferencesWithoutUnknownFields() throws Exception {
        exportFixture(SNAPSHOT);
        SQLiteDatabase db = source.getWritableDatabase();
        String details = new JSONObject().put("code", "TEST_CODE").put("extra", "ignored").toString();
        String references = new JSONArray().put(new JSONObject().put("url", "https://example.org/article"))
                .put(new JSONObject().put("url", "file:///unavailable")).toString();
        db.execSQL("UPDATE messages SET details_json=?,citations_json=? WHERE role='assistant'", new Object[]{details, references});
        ByteArrayOutputStream archive = new ByteArrayOutputStream();
        new ChatBackup(source, original, root).exportTo(archive, false);
        restore(new ChatBackup(target, destination, root), archive.toByteArray());
        SQLiteDatabase restored = target.getReadableDatabase();
        JSONObject saved = new JSONObject(value(restored, "SELECT details_json FROM messages WHERE role='assistant'"));
        assertEquals("TEST_CODE", saved.getString("code"));
        assertEquals(1, saved.length());
        JSONArray citations = new JSONArray(value(restored, "SELECT citations_json FROM messages WHERE role='assistant'"));
        assertEquals(1, citations.length());
        assertEquals("https://example.org/article", citations.getJSONObject(0).getString("url"));
    }

    private static JSONObject restore(ChatBackup backup, byte[] bytes) throws Exception {
        String id = backup.prepareImport(new ByteArrayInputStream(bytes)).getString("previewId");
        return backup.confirmImport(id);
    }

    private byte[] exportFixture(String customInstructions) throws Exception {
        File docs = new File(original, "chat-documents");
        assertTrue(docs.mkdirs());
        byte[] bytes = CONTENT.getBytes(StandardCharsets.UTF_8);
        try (FileOutputStream out = new FileOutputStream(new File(docs, ATTACHMENT + ".txt"))) {
            out.write(bytes);
        }
        SQLiteDatabase db = source.getWritableDatabase();
        addChat(db, SOURCE_CHAT);
        db.execSQL("UPDATE conversations SET custom_instructions=? WHERE id=?", new Object[]{customInstructions, SOURCE_CHAT});
        JSONObject document = new JSONObject().put("id", ATTACHMENT).put("name", "sample.txt")
                .put("mimeType", "text/plain").put("size", bytes.length).put("inputTokens", 20);
        addMessage(db, SOURCE_CHAT, FIRST_MESSAGE, "user", document.toString());
        addMessage(db, SOURCE_CHAT, UUID.randomUUID().toString(), "assistant", null);
        db.execSQL("UPDATE messages SET voice_reply=1 WHERE role='assistant'");
        db.execSQL("INSERT INTO settings (key,value) VALUES ('preferences',?)",
                new Object[]{new JSONObject().put("customInstructions", CUSTOM).toString()});
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        new ChatBackup(source, original, root).exportTo(out, false);
        return out.toByteArray();
    }

    private static void addChat(SQLiteDatabase db, String id) {
        db.execSQL("INSERT INTO conversations (id,title,model_key,created_at,updated_at) VALUES (?,'Test','mock',1,1)", new Object[]{id});
    }

    private static void addMessage(SQLiteDatabase db, String chat, String id, String role, String document) {
        db.execSQL("INSERT INTO messages (id,conversation_id,role,text,status,created_at,document_json) VALUES (?,?,?,'Example','completed',1,?)",
                new Object[]{id, chat, role, document});
    }

    private static String value(SQLiteDatabase db, String sql) {
        try (Cursor row = db.rawQuery(sql, null)) {
            assertTrue(row.moveToFirst());
            return row.getString(0);
        }
    }

    private static void delete(File path) {
        File[] contents = path.listFiles();
        if (contents != null) for (File child : contents) delete(child);
        path.delete();
    }
}
