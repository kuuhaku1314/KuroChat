package party.kuroneko.chat;

import static org.junit.Assert.*;
import android.content.Context;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.security.MessageDigest;
import java.util.Locale;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class UpdateValidationTest {
    @Test
    public void matchesApkHeadersWithoutConfusingMissingAndMismatchedLengths() {
        String apk = "application/vnd.android.package-archive";
        assertTrue(KuroChatUpdaterPlugin.validHeaders(apk + "; charset=binary", 17, 17));
        assertTrue(KuroChatUpdaterPlugin.validHeaders(apk, -1, 17));
        assertFalse(KuroChatUpdaterPlugin.validHeaders(apk, 0, 17));
        assertFalse(KuroChatUpdaterPlugin.validHeaders(apk, 4_294_967_313L, 17));
        assertFalse(KuroChatUpdaterPlugin.validHeaders("text/html", 17, 17));
    }

    @Test
    public void installerRechecksCachedBytesAfterSystemPickerReturns() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        byte[] data = {80, 75, 3, 4};
        File file = File.createTempFile("update-check-", ".apk", context.getCacheDir());
        try {
            try (FileOutputStream out = new FileOutputStream(file)) { out.write(data); }
            StringBuilder hash = new StringBuilder();
            for (byte value : MessageDigest.getInstance("SHA-256").digest(data)) {
                hash.append(String.format(Locale.ROOT, "%02x", value));
            }
            KuroChatUpdaterPlugin.checkDigest(file, data.length, hash.toString());
            try (FileOutputStream out = new FileOutputStream(file)) { out.write(new byte[data.length]); }
            assertThrows(IOException.class, () -> KuroChatUpdaterPlugin.checkDigest(file, data.length, hash.toString()));
            assertTrue(file.delete());
            assertThrows(IOException.class, () -> KuroChatUpdaterPlugin.checkDigest(file, data.length, hash.toString()));
        } finally {
            file.delete();
        }
    }
}
