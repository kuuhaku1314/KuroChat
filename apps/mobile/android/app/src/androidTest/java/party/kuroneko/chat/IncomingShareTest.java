package party.kuroneko.chat;

import static org.junit.Assert.*;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.filters.SdkSuppress;
import androidx.test.platform.app.InstrumentationRegistry;
import com.getcapacitor.JSObject;
import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class IncomingShareTest {
    private final Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();

    @Test
    public void ignoresRecentsAndNormalizesSupportedFormats() {
        Intent send = new Intent(Intent.ACTION_SEND);
        assertTrue(KuroChatSharePlugin.isFreshShare(send));
        assertFalse(KuroChatSharePlugin.isFreshShare(send.addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY)));
        assertEquals("csv", KuroChatSharePlugin.extension("text/plain; charset=utf-8", "table.csv"));
        assertEquals("md", KuroChatSharePlugin.extension("text/markdown", "notes"));
        assertEquals("png", KuroChatSharePlugin.extension("image/*", "photo.PNG"));
        assertEquals("", KuroChatSharePlugin.extension("text/plain", "photo.jpg"));
        assertEquals("", KuroChatSharePlugin.extension("image/jpeg", "report.pdf"));
    }

    @Test
    public void checksPdfAndImageTypesBeforeOfferingTheFile() throws Exception {
        File file = File.createTempFile("share-", ".tmp", context.getCacheDir());
        try {
            try (java.io.FileOutputStream out = new java.io.FileOutputStream(file)) {
                out.write("%PDF-1.4".getBytes(java.nio.charset.StandardCharsets.US_ASCII));
            }
            KuroChatSharePlugin.checkType(file, "application/pdf");
            assertThrows(IOException.class, () -> KuroChatSharePlugin.checkType(file, "image/jpeg"));
        } finally {
            file.delete();
        }
    }

    @Test
    public void acceptsSingleTextAndRejectsMultipleItemsAndFileUris() throws Exception {
        JSObject item = new JSObject();
        File unused = new File(context.getCacheDir(), "unused-share");
        Intent intent = new Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, "第二段文字");
        KuroChatSharePlugin.receive(context, intent, item, unused);
        assertEquals("第二段文字", item.getString("text"));
        assertFalse(unused.exists());
        ClipData clip = ClipData.newPlainText("", "1");
        clip.addItem(new ClipData.Item("2"));
        intent.setClipData(clip);
        assertThrows(IOException.class, () -> KuroChatSharePlugin.receive(context, intent, item, unused));
        intent.setClipData(null);
        intent.putExtra(Intent.EXTRA_STREAM, Uri.fromFile(unused));
        assertThrows(IOException.class, () -> KuroChatSharePlugin.receive(context, intent, item, unused));
        intent.putExtra(Intent.EXTRA_STREAM, Uri.parse("content://" + context.getPackageName() + ".updates/release.apk"));
        assertThrows(IOException.class, () -> KuroChatSharePlugin.receive(context, intent, item, unused));
        intent.putExtra(Intent.EXTRA_STREAM, Uri.parse("content://0@" + context.getPackageName() + ".updates/release.apk"));
        assertThrows(IOException.class, () -> KuroChatSharePlugin.receive(context, intent, item, unused));
    }

    @Test @SdkSuppress(minSdkVersion = 29)
    public void copiesContentUriBeforeTheSendingAppReleasesIt() throws Exception {
        File input = File.createTempFile("share-source-", ".csv", context.getCacheDir());
        File copy = File.createTempFile("share-result-", ".tmp", context.getCacheDir());
        Uri uri = null;
        byte[] csv = "name,qty\ncat,2\n".getBytes(java.nio.charset.StandardCharsets.UTF_8);
        try {
            Files.write(input.toPath(), csv);
            uri = DownloadFiles.publish(context.getContentResolver(), input, input.getName(), "text/csv");
            String reportedType = context.getContentResolver().getType(uri);
            assertEquals(reportedType, "csv", KuroChatSharePlugin.extension(reportedType, input.getName()));
            Intent intent = new Intent(Intent.ACTION_SEND).setType("text/csv").putExtra(Intent.EXTRA_TEXT, "整理表格");
            intent.setClipData(ClipData.newRawUri("", uri));
            JSObject item = new JSObject();
            KuroChatSharePlugin.receive(context, intent, item, copy);
            context.getContentResolver().delete(uri, null, null);
            uri = null;
            assertEquals("整理表格", item.getString("text"));
            assertEquals(input.getName(), item.getString("name"));
            assertEquals("text/csv", item.getString("mime"));
            assertArrayEquals(csv, Files.readAllBytes(copy.toPath()));
        } finally {
            if (uri != null) context.getContentResolver().delete(uri, null, null);
            input.delete();
            copy.delete();
        }
    }
}
