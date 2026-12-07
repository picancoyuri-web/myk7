package br.com.ntech.myk7;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // plugins nativos do próprio app (os do npm o Capacitor registra sozinho)
        registerPlugin(ShazamPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
