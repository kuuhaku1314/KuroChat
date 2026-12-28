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
        if (state != null && Intent.ACTION_SEND.equals(getIntent().getAction())) {
            setIntent(new Intent(Intent.ACTION_MAIN));
        }
        super.onCreate(state);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        if (intent == null || !Intent.ACTION_SEND.equals(intent.getAction())) {
            super.onNewIntent(intent);
            return;
        }
        Intent main = new Intent(Intent.ACTION_MAIN);
        super.onNewIntent(KuroChatSharePlugin.isFreshShare(intent) ? intent : main);
        setIntent(main);
    }
}
