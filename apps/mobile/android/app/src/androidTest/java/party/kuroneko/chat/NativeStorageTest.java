package party.kuroneko.chat;

import static org.junit.Assert.*;
import android.content.Context;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.security.KeyStore;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class NativeStorageTest {
    private final Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();

    @Test
    public void rePairAfterKeyLossKeepsCredentialsEncryptedAndExplicitClearRemovesTheKey() throws Exception {
        String alias = "kurochat-test-" + UUID.randomUUID();
        String token = "knd_" + new String(new char[64]).replace('\0', 'a');
        SharedPreferences storage = context.getSharedPreferences(alias, Context.MODE_PRIVATE);
        KeyStore keys = KeyStore.getInstance("AndroidKeyStore");
        keys.load(null);
        DeviceCredentials credentials = new DeviceCredentials(storage, alias);
        try {
            assertNull(credentials.read());
            credentials.write(token);
            String stored = storage.getString("device_credential", null);
            assertNotNull(stored);
            assertFalse(stored.contains(token));
            assertEquals(token, credentials.read());
            assertTrue(keys.containsAlias(alias));
            keys.deleteEntry(alias);
            assertNull(credentials.read());
            assertEquals(stored, storage.getString("device_credential", null));
            credentials.write(token);
            assertEquals(token, credentials.read());
            assertTrue(storage.edit().putString("device_credential", stored).commit());
            assertNull(credentials.read());
            credentials.write(token);
            assertEquals(token, credentials.read());
            credentials.clear();
            assertFalse(keys.containsAlias(alias));
            assertNull(credentials.read());
        } finally {
            keys.deleteEntry(alias);
            context.deleteSharedPreferences(alias);
        }
    }

    @Test
    public void nullableQueryParametersAndNumericColumnTypesSurviveSqlite() throws Exception {
        String name = "kurochat-test-" + UUID.randomUUID() + ".db";
        try (LocalDatabase db = new LocalDatabase(context, name)) {
            SQLiteDatabase sql = db.getWritableDatabase();
            JSONArray args = new JSONArray().put(JSONObject.NULL).put("null").put("abc");
            try (Cursor row = KuronekoStoragePlugin.select(sql, "SELECT ?, ?, ?, 1.75", args)) {
                assertTrue(row.moveToFirst());
                assertTrue(row.isNull(0));
                assertEquals("null", row.getString(1));
                assertEquals("abc", row.getString(2));
                assertEquals(Cursor.FIELD_TYPE_FLOAT, row.getType(3));
            }
        } finally {
            context.deleteDatabase(name);
        }
    }
}
