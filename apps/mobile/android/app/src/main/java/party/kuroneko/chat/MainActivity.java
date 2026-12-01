package party.kuroneko.chat;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle state) {
        registerPlugin(KuronekoStoragePlugin.class);
        registerPlugin(KuroChatUpdaterPlugin.class);
        super.onCreate(state);
    }
}
