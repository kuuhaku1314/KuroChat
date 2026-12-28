import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.zip.ZipFile;

// Invoked in a private temporary directory using the build JDK.
class ReadApkAssets {
    private static void copy(ZipFile apk, String entry, String target) throws IOException {
        final int limit = 128 * 1024;
        var file = apk.getEntry(entry);
        if (file == null || file.getSize() > limit) throw new IOException("Missing or oversized " + entry);
        try (var stream = apk.getInputStream(file)) {
            byte[] bytes = stream.readNBytes(limit + 1);
            if (bytes.length > limit || bytes.length != file.getSize()) throw new IOException("Invalid size for " + entry);
            Files.write(Path.of(target), bytes);
        }
    }

    public static void main(String[] args) throws IOException {
        try (var apk = new ZipFile(args[0])) {
            copy(apk, "assets/capacitor.config.json", "config.json");
            copy(apk, "assets/public/index.html", "index.html");
        }
    }
}
