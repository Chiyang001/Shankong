package app.shankong.remote;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.Handler;
import android.os.Looper;

import androidx.webkit.ProxyConfig;
import androidx.webkit.ProxyController;
import androidx.webkit.WebViewFeature;

import java.net.URI;
import java.util.concurrent.Executor;

/** Chooses an app-local route without changing the device's VPN or proxy configuration. */
final class DirectNetwork implements AutoCloseable {
    private final ConnectivityManager connectivity;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable updateRoute = this::updateRoute;
    private final ConnectivityManager.NetworkCallback defaultNetwork = new RouteCallback();
    private final ConnectivityManager.NetworkCallback physicalNetworks = new RouteCallback();
    private Network boundNetwork;
    private boolean usingCustomProxy;
    private boolean closed;

    DirectNetwork(Context context) {
        connectivity = context.getSystemService(ConnectivityManager.class);
        if (connectivity == null) return;
        connectivity.registerDefaultNetworkCallback(defaultNetwork, handler);
        connectivity.registerNetworkCallback(new NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
                .build(), physicalNetworks, handler);
        updateRoute();
    }

    private SignalingTunnel tunnel;

    void configureWebViewProxy(String proxy, Executor executor, Runnable onReady) {
        if (WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) {
            ProxyConfig.Builder config = new ProxyConfig.Builder();
            SignalingTunnel previous = tunnel;
            SignalingTunnel replacement = null;
            boolean custom = !proxy.isEmpty() && !"direct".equals(proxy);
            if (custom) {
                config.addProxyRule(proxy).addBypassRule("appassets.androidplatform.net");
            } else if (proxy.isEmpty() && connectivity != null && !BuildConfig.SIGNAL_URL.isEmpty() &&
                    WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE_REVERSE_BYPASS)) {
                try {
                    URI endpoint = URI.create(BuildConfig.SIGNAL_URL);
                    String host = endpoint.getHost();
                    if ("wss".equalsIgnoreCase(endpoint.getScheme()) && host != null && host.matches("[a-zA-Z0-9.-]+")) {
                        int port = endpoint.getPort() < 0 ? 443 : endpoint.getPort();
                        replacement = new SignalingTunnel(connectivity, host, port, BuildConfig.SIGNAL_CONNECT_HOST);
                        config.addProxyRule("127.0.0.1:" + replacement.port()).addBypassRule(host).setReverseBypassEnabled(true);
                    }
                } catch (java.io.IOException | IllegalArgumentException ignored) { /* Use the normal route. */ }
            }
            if (!custom) config.addDirect();
            try {
                ProxyController.getInstance().setProxyOverride(config.build(), executor, () -> {
                    if (previous != null) previous.close();
                    if (!closed) onReady.run();
                });
                tunnel = replacement;
                usingCustomProxy = custom;
                if (connectivity != null) updateRoute();
            } catch (RuntimeException error) {
                if (replacement != null) replacement.close();
                throw error;
            }
        } else if (!proxy.isEmpty()) {
            throw new UnsupportedOperationException("WebView proxy override unavailable");
        } else {
            onReady.run();
        }
    }

    private class RouteCallback extends ConnectivityManager.NetworkCallback {
        @Override
        public void onAvailable(Network network) {
            scheduleUpdate();
        }

        @Override
        public void onLost(Network network) {
            scheduleUpdate();
        }

        @Override
        public void onCapabilitiesChanged(Network network, NetworkCapabilities capabilities) {
            scheduleUpdate();
        }

        @Override
        public void onBlockedStatusChanged(Network network, boolean blocked) {
            scheduleUpdate();
        }
    }

    private void scheduleUpdate() {
        if (closed) return;
        handler.removeCallbacks(updateRoute);
        handler.post(updateRoute);
    }

    @SuppressWarnings("deprecation") // Re-evaluate existing networks when the VPN or an underlying link changes.
    private void updateRoute() {
        if (usingCustomProxy) {
            clearBinding();
            return;
        }
        Network active = connectivity.getActiveNetwork();
        NetworkCapabilities activeCapabilities = active == null ? null : connectivity.getNetworkCapabilities(active);
        if (activeCapabilities != null && activeCapabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) {
            Network preferred = null;
            int preferredPriority = -1;
            for (Network network : connectivity.getAllNetworks()) {
                int priority = directPriority(connectivity.getNetworkCapabilities(network));
                if (priority > preferredPriority || (priority >= 0 && priority == preferredPriority && network.equals(boundNetwork))) {
                    preferred = network;
                    preferredPriority = priority;
                }
            }
            // Android rejects physical bindings for VPNs that forbid bypass.
            if (preferred != null && preferred.equals(boundNetwork) && preferred.equals(connectivity.getBoundNetworkForProcess())) return;
            if (preferred != null && connectivity.bindProcessToNetwork(preferred)) {
                boundNetwork = preferred;
                return;
            }
        }
        clearBinding();
    }

    private static int directPriority(NetworkCapabilities capabilities) {
        if (capabilities == null || !capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
                || !capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                || !capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) return -1;
        if (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) return 3;
        if (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return 2;
        return capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) ? 1 : 0;
    }

    private void clearBinding() {
        if (boundNetwork != null && boundNetwork.equals(connectivity.getBoundNetworkForProcess())) {
            connectivity.bindProcessToNetwork(null);
        }
        boundNetwork = null;
    }

    @Override
    public void close() {
        closed = true;
        if (tunnel != null) tunnel.close();
        handler.removeCallbacks(updateRoute);
        if (connectivity == null) return;
        connectivity.unregisterNetworkCallback(defaultNetwork);
        connectivity.unregisterNetworkCallback(physicalNetworks);
        clearBinding();
    }
}
