package com.jackbarkerapps.openkeep;

import android.content.Intent;
import android.util.Log;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginHandle;

import ee.forgr.capacitor.social.login.GoogleProvider;
import ee.forgr.capacitor.social.login.ModifiedMainActivityForSocialLoginPlugin;
import ee.forgr.capacitor.social.login.SocialLoginPlugin;

public class MainActivity extends BridgeActivity implements ModifiedMainActivityForSocialLoginPlugin {
    @Override
    public void onCreate(android.os.Bundle savedInstanceState) {
        registerPlugin(NoteStoragePlugin.class);
        registerPlugin(ClipboardImagePlugin.class);
        registerPlugin(WebDavFolderPlugin.class);
        registerPlugin(ShareIntentPlugin.class);
        // Play flavor only: F-Droid has no billing library (see PlayBillingPlugin.kt).
        registerPlugin(PlayBillingPlugin.class);
        ShareIntentPlugin.forgetHandledShare(this, savedInstanceState);
        super.onCreate(savedInstanceState);
    }

    @Override
    public void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);

        if (requestCode >= GoogleProvider.REQUEST_AUTHORIZE_GOOGLE_MIN && requestCode < GoogleProvider.REQUEST_AUTHORIZE_GOOGLE_MAX) {
            PluginHandle pluginHandle = getBridge().getPlugin("SocialLogin");
            if (pluginHandle == null) {
                Log.i("Google Activity Result", "SocialLogin plugin handle is null");
                return;
            }
            Plugin plugin = pluginHandle.getInstance();
            if (!(plugin instanceof SocialLoginPlugin)) {
                Log.i("Google Activity Result", "SocialLogin plugin instance is not SocialLoginPlugin");
                return;
            }
            if (resultCode == RESULT_CANCELED) {
                // The authorization screen was cancelled or dismissed (by the
                // user, or by Google). Forward it as a cancellation with no
                // data instead of passing possibly-null/stale data through
                // the success path, where it could be misread as a completed
                // sign-in or dropped without ever settling the plugin call.
                Log.i("Google Activity Result", "Google authorization cancelled (resultCode=RESULT_CANCELED)");
                ((SocialLoginPlugin) plugin).handleGoogleLoginIntent(requestCode, null);
                return;
            }
            if (data == null) {
                Log.i("Google Activity Result", "Google authorization returned no data");
                ((SocialLoginPlugin) plugin).handleGoogleLoginIntent(requestCode, null);
                return;
            }
            ((SocialLoginPlugin) plugin).handleGoogleLoginIntent(requestCode, data);
        }
    }

    @Override
    public void IHaveModifiedTheMainActivityForTheUseWithSocialLoginPlugin() {}
}
