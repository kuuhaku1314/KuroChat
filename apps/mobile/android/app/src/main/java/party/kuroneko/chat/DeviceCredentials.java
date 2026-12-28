package party.kuroneko.chat;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyPermanentlyInvalidatedException;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.Key;
import java.security.KeyStore;
import java.security.UnrecoverableKeyException;
import javax.crypto.AEADBadTagException;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** The database and attachments are independent of the device pairing. */
final class DeviceCredentials {
    private static final String ENTRY = "device_credential";
    private static final String TRANSFORMATION = "AES/GCM/NoPadding";
    private final SharedPreferences preferences;
    private final String alias;

    DeviceCredentials(Context context) {
        this(context.getSharedPreferences("kuroneko_credentials", Context.MODE_PRIVATE),
                "kuroneko-device-credential-v1");
    }

    DeviceCredentials(SharedPreferences preferences, String alias) {
        this.preferences = preferences;
        this.alias = alias;
    }

    private KeyStore store() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        return store;
    }

    private SecretKey key(boolean create) throws Exception {
        Key key = store().getKey(alias, null);
        if (key instanceof SecretKey) return (SecretKey) key;
        if (!create) return null;
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build());
        return generator.generateKey();
    }

    String read() throws Exception {
        String encrypted;
        byte[] iv, data;
        try {
            encrypted = preferences.getString(ENTRY, null);
            if (encrypted == null) return null;
            String[] parts = encrypted.split("\\.", 2);
            if (parts.length != 2) return null;
            iv = Base64.decode(parts[0], Base64.NO_WRAP);
            data = Base64.decode(parts[1], Base64.NO_WRAP);
            if (iv.length != 12 || data.length < 16) return null;
        } catch (IllegalArgumentException | ClassCastException invalidEncoding) {
            return null;
        }
        try {
            SecretKey secret = key(false);
            if (secret == null) return null;
            Cipher cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.DECRYPT_MODE, secret, new GCMParameterSpec(128, iv));
            String token = new String(cipher.doFinal(data), StandardCharsets.UTF_8);
            return token.matches("knd_[a-f0-9]{64}") ? token : null;
        } catch (KeyPermanentlyInvalidatedException | AEADBadTagException | UnrecoverableKeyException unavailable) {
            // A read must never delete a credential. Re-pairing replaces the
            // ciphertext, and a subsequent launch can retry a transient failure.
            return null;
        }
    }

    void write(String token) throws Exception {
        Cipher cipher = Cipher.getInstance(TRANSFORMATION);
        try {
            cipher.init(Cipher.ENCRYPT_MODE, key(true));
        } catch (KeyPermanentlyInvalidatedException | UnrecoverableKeyException invalid) {
            // Only an explicit replacement may regenerate a lost key.
            store().deleteEntry(alias);
            cipher = Cipher.getInstance(TRANSFORMATION);
            cipher.init(Cipher.ENCRYPT_MODE, key(true));
        }
        String encrypted = Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP) + "."
                + Base64.encodeToString(cipher.doFinal(token.getBytes(StandardCharsets.UTF_8)), Base64.NO_WRAP);
        if (!preferences.edit().putString(ENTRY, encrypted).commit()) throw new IOException();
    }

    void clear() throws Exception {
        if (!preferences.edit().remove(ENTRY).commit()) throw new IOException();
        store().deleteEntry(alias);
    }
}
