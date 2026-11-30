package app.purss;

import android.os.Bundle;
import app.purss.device.PurssDevicePlugin;
import app.purss.playback.PurssPlayerPlugin;
import com.getcapacitor.BridgeActivity;

/** Shared native registrations used by both Android distributions. */
public class PurssBaseActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(PurssDevicePlugin.class);
        registerPlugin(PurssPlayerPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
