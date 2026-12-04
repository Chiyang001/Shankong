package app.shankong.remote;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;

import androidx.webkit.ProxyConfig;
import androidx.webkit.ProxyController;
import androidx.webkit.WebViewFeature;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.net.Inet4Address;
import java.net.URI;
import java.util.concurrent.Executor;

/** Chooses an app-local route without changing the device's VPN or proxy configuration. */
final class DirectNetwork implements AutoCloseable {
    private final ConnectivityManager connectivity;
    private final WifiManager wifi;
    private WifiManager.WifiLock viewerWifiLock;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable updateRoute = this::updateRoute;
    private final ConnectivityManager.NetworkCallback defaultNetwork = new RouteCallback();
    private final ConnectivityManager.NetworkCallback physicalNetworks = new RouteCallback();
    private Network boundNetwork;
    private boolean usingCustomProxy;
    private boolean closed;

    DirectNetwork(Context context) {
        connectivity = context.getSystemService(ConnectivityManager.class);
        wifi = context.getApplicationContext().getSystemService(WifiManager.class);
        if (connectivity == null) return;
        connectivity.registerDefaultNetworkCallback(defaultNetwork, handler);
        connectivity.registerNetworkCallback(new NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
                .build(), physicalNetworks, handler);
        updateRoute();
    }

    void setViewerWifiLatency(boolean active) {
        if (wifi == null || Build.VERSION.SDK_INT < 29) return;
        if (!active) {
            if (viewerWifiLock != null && viewerWifiLock.isHeld()) viewerWifiLock.release();
            return;
        }
        if (closed) return;
        try {
            if (viewerWifiLock == null) {
                viewerWifiLock = wifi.createWifiLock(WifiManager.WIFI_MODE_FULL_LOW_LATENCY, "Shankong:remote-control");
                viewerWifiLock.setReferenceCounted(false);
            }
            if (!viewerWifiLock.isHeld()) viewerWifiLock.acquire();
        } catch (RuntimeException ignored) { /* The device may not support this Wi-Fi mode. */ }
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

    JSONObject lanPaths(JSONArray peers) throws JSONException {
        JSONArray local = new JSONArray();
        JSONObject matches = new JSONObject();
        JSONObject paths = new JSONObject().put("local", local).put("matches", matches);
        if (connectivity == null) return paths;
        Network route = connectivity.getBoundNetworkForProcess();
        if (route == null) route = connectivity.getActiveNetwork();
        if (route == null) return paths;
        NetworkCapabilities caps = connectivity.getNetworkCapabilities(route);
        if (caps == null || !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
                || !(caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET))) return paths;
        LinkProperties properties = connectivity.getLinkProperties(route);
        if (properties == null) return paths;
        for (LinkAddress link : properties.getLinkAddresses()) {
            if (!(link.getAddress() instanceof Inet4Address) || !link.getAddress().isSiteLocalAddress()
                    || link.getPrefixLength() <= 0) continue;
            String address = link.getAddress().getHostAddress();
            local.put(address);
            long mask = 0xffff_ffffL << (32 - link.getPrefixLength());
            long subnet = ipv4(address) & mask;
            for (int i = 0; peers != null && i < Math.min(peers.length(), 32); i++) {
                String peer = peers.optString(i);
                long candidate = ipv4(peer);
                if (peer.equals(address) || candidate < 0 || (candidate & mask) != subnet) continue;
                JSONArray candidates = matches.optJSONArray(peer);
                if (candidates == null) {
                    candidates = new JSONArray();
                    matches.put(peer, candidates);
                }
                candidates.put(address);
            }
        }
        return paths;
    }

    private static long ipv4(String address) {
        if (address.length() > 15 || !address.matches("[0-9]{1,3}(\\.[0-9]{1,3}){3}")) return -1;
        long bits = 0;
        for (String part : address.split("\\.")) {
            int octet = Integer.parseInt(part);
            if (octet > 255) return -1;
            bits = (bits << 8) | octet;
        }
        return bits;
    }

    private void clearBinding() {
        if (boundNetwork != null && boundNetwork.equals(connectivity.getBoundNetworkForProcess())) {
            connectivity.bindProcessToNetwork(null);
        }
        boundNetwork = null;
    }

    @Override
    public void close() {
        setViewerWifiLatency(false);
        closed = true;
        if (tunnel != null) tunnel.close();
        handler.removeCallbacks(updateRoute);
        if (connectivity == null) return;
        connectivity.unregisterNetworkCallback(defaultNetwork);
        connectivity.unregisterNetworkCallback(physicalNetworks);
        clearBinding();
    }
}
