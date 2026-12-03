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
            Intent intent = new Intent(Intent.ACTION_SEND).setType("text/csv").putExtra(Intent.EXTRA_TEXT, "整理表格");
            intent.setClipData(ClipData.newRawUri("", uri));
            JSObject item = new JSObject();
            KuroChatSharePlugin.receive(context, intent, item, copy);
            context.getContentResolver().delete(uri, null, null);
            uri = null;
            assertEquals("整理表格", item.getString("text"));
            assertEquals(input.getName(), item.getString("name"));
            assertArrayEquals(csv, Files.readAllBytes(copy.toPath()));
        } finally {
            if (uri != null) context.getContentResolver().delete(uri, null, null);
            input.delete();
            copy.delete();
        }
    }
}
