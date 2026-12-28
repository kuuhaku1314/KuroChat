package party.kuroneko.chat;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import androidx.annotation.RequiresApi;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;

final class DownloadFiles {
    private DownloadFiles() {}

    static Intent createDocument(String name, String mime) {
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType(mime);
        intent.putExtra(Intent.EXTRA_TITLE, name);
        if (Build.VERSION.SDK_INT >= 26) {
            intent.putExtra(DocumentsContract.EXTRA_INITIAL_URI, DocumentsContract.buildDocumentUri(
                    "com.android.externalstorage.documents", "primary:" + Environment.DIRECTORY_DOWNLOADS));
        }
        return intent;
    }

    static OutputStream openOutput(ContentResolver resolver, Uri destination) throws IOException {
        OutputStream output;
        try {
            output = resolver.openOutputStream(destination, "wt");
        } catch (IllegalArgumentException | UnsupportedOperationException | FileNotFoundException unsupported) {
            // Some document providers only support the base write mode.
            output = resolver.openOutputStream(destination, "w");
        }
        if (output == null) throw new IOException();
        return output;
    }

    static void copyTo(ContentResolver resolver, File source, Uri destination) throws IOException {
        try (InputStream input = new FileInputStream(source);
             OutputStream output = openOutput(resolver, destination)) {
            byte[] buffer = new byte[64 * 1024];
            for (int count; (count = input.read(buffer)) != -1; ) output.write(buffer, 0, count);
        }
    }

    @RequiresApi(29)
    static Uri publish(ContentResolver resolver, File source, String name, String mime) throws IOException {
        ContentValues values = new ContentValues();
        values.put(MediaStore.Downloads.DISPLAY_NAME, name);
        values.put(MediaStore.Downloads.MIME_TYPE, mime);
        values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/");
        values.put(MediaStore.Downloads.IS_PENDING, 1);
        Uri item = resolver.insert(MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY), values);
        if (item == null) throw new IOException();
        try {
            copyTo(resolver, source, item);
            values.clear();
            values.put(MediaStore.Downloads.IS_PENDING, 0);
            if (resolver.update(item, values, null, null) != 1) throw new IOException();
            return item;
        } catch (IOException | RuntimeException error) {
            try { resolver.delete(item, null, null); }
            catch (RuntimeException cleanupError) { error.addSuppressed(cleanupError); }
            throw error;
        }
    }
}
