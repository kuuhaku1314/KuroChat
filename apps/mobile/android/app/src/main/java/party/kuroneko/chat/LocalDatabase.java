package party.kuroneko.chat;

import android.content.Context;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;

final class LocalDatabase extends SQLiteOpenHelper {
    LocalDatabase(Context context) {
        this(context, "kuroneko-chat.db");
    }

    LocalDatabase(Context context, String name) {
        super(context, name, null, 13);
    }

    @Override
    public void onConfigure(SQLiteDatabase db) {
        db.setForeignKeyConstraintsEnabled(true);
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, "
                + "model_key TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, "
                + "reasoning_effort TEXT, custom_instructions TEXT, answer_detail TEXT, pinned_at INTEGER)");
        db.execSQL("CREATE TABLE messages (ordinal INTEGER PRIMARY KEY AUTOINCREMENT, "
                + "id TEXT NOT NULL UNIQUE, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE, "
                + "role TEXT NOT NULL CHECK (role IN ('user','assistant')), text TEXT NOT NULL, "
                + "status TEXT NOT NULL CHECK (status IN ('completed','streaming','interrupted','stopped','failed')), "
                + "error TEXT, created_at INTEGER NOT NULL, image_json TEXT, citations_json TEXT, document_json TEXT, "
                + "image_generation INTEGER NOT NULL DEFAULT 0, reasoning_effort TEXT, resume_request_id TEXT, artifacts_json TEXT, "
                + "finish_reason TEXT, cancel_requested INTEGER NOT NULL DEFAULT 0, details_json TEXT, "
                + "voice_reply INTEGER NOT NULL DEFAULT 0)");
        createAttempts(db);
        db.execSQL("CREATE INDEX message_thread ON messages (conversation_id, ordinal)");
        db.execSQL("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        if (oldVersion < 2) db.execSQL("ALTER TABLE messages ADD COLUMN image_json TEXT");
        if (oldVersion < 3) db.execSQL("ALTER TABLE messages ADD COLUMN citations_json TEXT");
        if (oldVersion < 4) db.execSQL("ALTER TABLE messages ADD COLUMN document_json TEXT");
        if (oldVersion < 5) db.execSQL("ALTER TABLE messages ADD COLUMN image_generation INTEGER NOT NULL DEFAULT 0");
        if (oldVersion < 6) db.execSQL("ALTER TABLE messages ADD COLUMN reasoning_effort TEXT");
        if (oldVersion < 7) db.execSQL("ALTER TABLE conversations ADD COLUMN reasoning_effort TEXT");
        if (oldVersion < 8) db.execSQL("ALTER TABLE messages ADD COLUMN resume_request_id TEXT");
        if (oldVersion < 9) db.execSQL("ALTER TABLE conversations ADD COLUMN custom_instructions TEXT");
        if (oldVersion < 10) db.execSQL("ALTER TABLE messages ADD COLUMN artifacts_json TEXT");
        if (oldVersion < 11) {
            db.execSQL("ALTER TABLE messages ADD COLUMN finish_reason TEXT");
            db.execSQL("ALTER TABLE messages ADD COLUMN cancel_requested INTEGER NOT NULL DEFAULT 0");
            db.execSQL("ALTER TABLE messages ADD COLUMN details_json TEXT");
            createAttempts(db);
        }
        if (oldVersion < 12) db.execSQL("ALTER TABLE messages ADD COLUMN voice_reply INTEGER NOT NULL DEFAULT 0");
        if (oldVersion < 13) {
            db.execSQL("ALTER TABLE conversations ADD COLUMN answer_detail TEXT");
            db.execSQL("ALTER TABLE conversations ADD COLUMN pinned_at INTEGER");
        }
    }

    private void createAttempts(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE reply_attempts (reply_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE, "
                + "request_id TEXT, data TEXT NOT NULL)");
    }
}
