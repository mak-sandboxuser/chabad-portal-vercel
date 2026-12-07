package org.chabadbedford.memberportal;

import android.graphics.Color;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

/**
 * App's main screen: Capacitor's web view plus the app's own native plugin (PortalLinksPlugin).
 *
 * Android 15+ draws apps edge to edge, under the status bar and navigation bar. The web view is
 * kept inside the safe area (and above the keyboard) by padding its parent; the strip left behind
 * the status bar is painted the page's colour (see native-bridge.js → PortalLinks.setPageBackground).
 */
public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(PortalLinksPlugin.class);
        super.onCreate(savedInstanceState);
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        keepWebViewInSafeArea();
        setPageBackground(Color.WHITE);
    }

    private ViewGroup webViewParent() {
        View webView = bridge != null ? bridge.getWebView() : null;
        return webView != null && webView.getParent() instanceof ViewGroup ? (ViewGroup) webView.getParent() : null;
    }

    private void keepWebViewInSafeArea() {
        ViewGroup parent = webViewParent();
        if (parent == null) return;
        ViewCompat.setOnApplyWindowInsetsListener(parent, (v, windowInsets) -> {
            Insets bars = windowInsets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            Insets keyboard = windowInsets.getInsets(WindowInsetsCompat.Type.ime());
            v.setPadding(bars.left, bars.top, bars.right, Math.max(bars.bottom, keyboard.bottom));
            return WindowInsetsCompat.CONSUMED;
        });
        ViewCompat.requestApplyInsets(parent);
    }

    /** Status and navigation bar strips match the page, with dark icons on light pages. */
    void setPageBackground(int color) {
        ViewGroup parent = webViewParent();
        if (parent != null) parent.setBackgroundColor(color);
        getWindow().getDecorView().setBackgroundColor(color);
        boolean lightPage = (0.299 * Color.red(color) + 0.587 * Color.green(color) + 0.114 * Color.blue(color)) / 255 > 0.5;
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        controller.setAppearanceLightStatusBars(lightPage);
        controller.setAppearanceLightNavigationBars(lightPage);
    }
}
