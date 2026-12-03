package party.kuroneko.chat;

import android.content.Intent;
import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle state) {
        registerPlugin(KuronekoStoragePlugin.class);
        registerPlugin(KuroChatUpdaterPlugin.class);
        registerPlugin(KuroChatSharePlugin.class);
        if (state != null && state.getBoolean("receivedShare") && Intent.ACTION_SEND.equals(getIntent().getAction())) {
            setIntent(new Intent(Intent.ACTION_MAIN));
        }
        super.onCreate(state);
    }

    @Override
    public void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        state.putBoolean("receivedShare", Intent.ACTION_SEND.equals(getIntent().getAction()));
    }
}
