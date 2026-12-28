package party.kuroneko.chat;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.filters.SdkSuppress;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.File;
import java.io.InputStream;
import java.nio.file.Files;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class DownloadFilesTest {
    @Test
    @SdkSuppress(minSdkVersion = 29)
    public void apkCopyIsPublishedInDownloadsAndSavesDefaultToThatFolder() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        ContentResolver resolver = context.getContentResolver();
        String mime = "application/vnd.android.package-archive";
        byte[] contents = {80, 75, 3, 4};
        File source = File.createTempFile("download-test", ".apk", context.getCacheDir());
        Uri saved = null;
        try {
            Files.write(source.toPath(), contents);
            saved = DownloadFiles.publish(resolver, source, source.getName(), mime);
            String[] columns = {MediaStore.Downloads.RELATIVE_PATH, MediaStore.Downloads.IS_PENDING};
            try (Cursor cursor = resolver.query(saved, columns, null, null, null)) {
                assertNotNull(cursor);
                assertTrue(cursor.moveToFirst());
                assertEquals(Environment.DIRECTORY_DOWNLOADS + "/", cursor.getString(0));
                assertEquals(0, cursor.getInt(1));
            }
            try (InputStream input = resolver.openInputStream(saved)) {
                assertNotNull(input);
                byte[] copy = new byte[contents.length];
                new java.io.DataInputStream(input).readFully(copy);
                assertArrayEquals(contents, copy);
                assertEquals(-1, input.read());
            }
            Files.write(source.toPath(), new byte[]{1, 2});
            DownloadFiles.copyTo(resolver, source, saved);
            try (InputStream input = resolver.openInputStream(saved)) {
                assertNotNull(input);
                assertEquals(1, input.read());
                assertEquals(2, input.read());
                assertEquals(-1, input.read());
            }
        } finally {
            if (saved != null) resolver.delete(saved, null, null);
            source.delete();
        }
        Intent save = DownloadFiles.createDocument("result.md", "text/markdown");
        Uri initial = save.getParcelableExtra(DocumentsContract.EXTRA_INITIAL_URI);
        assertNotNull(initial);
        assertEquals("primary:" + Environment.DIRECTORY_DOWNLOADS, DocumentsContract.getDocumentId(initial));
        assertEquals("result.md", save.getStringExtra(Intent.EXTRA_TITLE));
    }
}
