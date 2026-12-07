package org.chabadbedford.memberportal;

import android.graphics.Color;
import android.net.Uri;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

/**
 * Android twin of the iOS PortalLinksPlugin (PortalBridge.swift in the portal repo).
 *
 * Keeps the portal inside the app when a page outside it sends the member back, and lets the
 * page set the status bar colour.
 *
 * Stripe Checkout opens inside the app (capacitor.config.json → server.allowNavigation), then
 * redirects to the web portal, e.g. https://<portal>/payment-success?payment=success&session_id=…
 * Without this, Android would open that page in Chrome, where the member is not signed in and
 * the payment would not be confirmed. Instead the same path and query load in the app.
 */
@CapacitorPlugin(name = "PortalLinks")
public class PortalLinksPlugin extends Plugin {

    /** Portal pages that external sites send members back to. */
    private static final Set<String> RETURN_PATHS = new HashSet<>(Arrays.asList("/payment-success", "/verify-login"));
    /** Values of ?payment= the backend uses on Stripe's success and cancel URLs. */
    private static final Set<String> PAYMENT_RESULTS = new HashSet<>(Arrays.asList("success", "cancel"));

    /** PortalLinks.setPageBackground({ red, green, blue }) with 0–255 values. */
    @PluginMethod
    public void setPageBackground(PluginCall call) {
        Double red = call.getDouble("red");
        Double green = call.getDouble("green");
        Double blue = call.getDouble("blue");
        if (red == null || green == null || blue == null) {
            call.reject("red, green and blue are required");
            return;
        }
        int color = Color.rgb((int) Math.round(red), (int) Math.round(green), (int) Math.round(blue));
        getActivity().runOnUiThread(() -> {
            if (getActivity() instanceof MainActivity) {
                ((MainActivity) getActivity()).setPageBackground(color);
            }
            call.resolve();
        });
    }

    @Override
    public Boolean shouldOverrideLoad(Uri url) {
        String scheme = url.getScheme() == null ? "" : url.getScheme().toLowerCase();
        String host = url.getHost() == null ? "" : url.getHost().toLowerCase();
        Uri appUrl = Uri.parse(bridge.getLocalUrl());
        if (!scheme.equals("http") && !scheme.equals("https")) return null;
        if (host.isEmpty() || host.equals("stripe.com") || host.endsWith(".stripe.com")) return null;
        // The app's own pages (https://localhost/…) load normally.
        if (host.equals(appUrl.getHost())) return null;

        String path = url.getPath() == null || url.getPath().isEmpty() ? "/" : url.getPath();
        String payment = url.getQueryParameter("payment");
        if (!RETURN_PATHS.contains(path) && (payment == null || !PAYMENT_RESULTS.contains(payment))) {
            return null;
        }

        Uri inApp = appUrl.buildUpon().encodedPath(path).encodedQuery(url.getEncodedQuery()).build();
        getActivity().runOnUiThread(() -> bridge.getWebView().loadUrl(inApp.toString()));
        return true;
    }
}
