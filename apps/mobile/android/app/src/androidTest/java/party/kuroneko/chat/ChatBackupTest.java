package party.kuroneko.chat;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteConstraintException;
import android.database.sqlite.SQLiteDatabase;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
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
        JSONObject first = targetBackup.restoreFrom(new ByteArrayInputStream(archive));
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

        JSONObject second = targetBackup.restoreFrom(new ByteArrayInputStream(archive));
        assertEquals(0, second.getInt("conversations"));
        assertEquals(1, second.getInt("skipped"));
        assertEquals("2", value(db, "SELECT COUNT(*) FROM messages"));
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
        new ChatBackup(source, original, root).exportTo(archive);
        new ChatBackup(target, destination, root).restoreFrom(new ByteArrayInputStream(archive.toByteArray()));
        SQLiteDatabase restored = target.getReadableDatabase();
        assertEquals(references, value(restored, "SELECT citations_json FROM messages WHERE role='assistant'"));
        assertEquals("interrupted", value(restored, "SELECT status FROM messages WHERE role='assistant'"));
    }

    @Test
    public void importPreservesAnEmptyConversationPreference() throws Exception {
        byte[] archive = exportFixture("");
        new ChatBackup(target, destination, root).restoreFrom(new ByteArrayInputStream(archive));
        assertEquals("", value(target.getReadableDatabase(), "SELECT custom_instructions FROM conversations"));
    }

    @Test
    public void importUsesBackupPreferenceWhenConversationSnapshotIsMissing() throws Exception {
        byte[] archive = exportFixture(null);
        new ChatBackup(target, destination, root).restoreFrom(new ByteArrayInputStream(archive));
        assertEquals(CUSTOM, value(target.getReadableDatabase(), "SELECT custom_instructions FROM conversations"));
    }

    @Test
    public void conflictRollsBackRowsAndRemappedFiles() throws Exception {
        byte[] archive = exportFixture(SNAPSHOT);
        SQLiteDatabase db = target.getWritableDatabase();
        addChat(db, LOCAL_CHAT);
        addMessage(db, LOCAL_CHAT, FIRST_MESSAGE, "user", null);
        addMessage(db, LOCAL_CHAT, UUID.randomUUID().toString(), "assistant", null);
        ChatBackup targetBackup = new ChatBackup(target, destination, root);

        assertThrows(SQLiteConstraintException.class, () -> targetBackup.restoreFrom(new ByteArrayInputStream(archive)));
        assertEquals(LOCAL_CHAT, value(db, "SELECT id FROM conversations"));
        assertEquals("1", value(db, "SELECT COUNT(*) FROM conversations"));
        assertEquals("2", value(db, "SELECT COUNT(*) FROM messages"));
        assertEquals("0", value(db, "SELECT COUNT(*) FROM settings"));
        assertEquals(0, new File(destination, "chat-documents").list().length);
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
        db.execSQL("INSERT INTO settings (key,value) VALUES ('preferences',?)",
                new Object[]{new JSONObject().put("customInstructions", CUSTOM).toString()});
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        new ChatBackup(source, original, root).exportTo(out);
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
