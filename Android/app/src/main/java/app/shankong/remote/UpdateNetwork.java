package app.shankong.remote;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;

final class UpdateNetwork {
    private static final String[] SOURCES = {"https://gh-proxy.com/", "https://gh-proxy.org/", ""};
    private final Proxy proxy;
    private volatile boolean cancelled;

    UpdateNetwork(String proxyUrl) {
        if (proxyUrl.isEmpty()) proxy = null;
        else if ("direct".equals(proxyUrl)) proxy = Proxy.NO_PROXY;
        else {
            URI address = URI.create(proxyUrl);
            proxy = new Proxy("socks5".equals(address.getScheme()) ? Proxy.Type.SOCKS : Proxy.Type.HTTP,
                    InetSocketAddress.createUnresolved(address.getHost(), address.getPort()));
        }
    }

    void cancel() { cancelled = true; }

    private void checkCancelled() throws InterruptedIOException {
        if (cancelled || Thread.currentThread().isInterrupted()) throw new InterruptedIOException();
    }

    // API and page metadata must never be fetched through a download mirror.
    private HttpURLConnection open(String address, boolean apk) throws IOException {
        URL url = new URL(address);
        for (int i = 0; i < 6; ++i) {
            checkCancelled();
            if (!"https".equals(url.getProtocol()) || url.getUserInfo() != null ||
                    (url.getPort() != -1 && url.getPort() != 443)) throw new IOException("Unsafe redirect");
            String host = url.getHost();
            if (!host.equals("github.com") && !host.equals("api.github.com") &&
                    !(apk && (host.equals("gh-proxy.com") || host.equals("gh-proxy.org") ||
                            host.endsWith(".githubusercontent.com")))) throw new IOException("Unknown host");
            HttpURLConnection http = (HttpURLConnection) (proxy == null ? url.openConnection() : url.openConnection(proxy));
            http.setInstanceFollowRedirects(false);
            http.setUseCaches(false);
            http.setConnectTimeout(5000);
            http.setReadTimeout(8000);
            http.setRequestProperty("User-Agent", "Shankong-Android-Updater");
            http.setRequestProperty("Accept-Encoding", "identity");
            try {
                int status = http.getResponseCode();
                if (status == 200) return http;
                String location = http.getHeaderField("Location");
                if (status < 300 || status >= 400 || location == null) throw new IOException("HTTP " + status);
                url = new URL(url, location);
            } catch (IOException | RuntimeException failure) {
                http.disconnect();
                throw failure;
            }
            http.disconnect();
        }
        throw new IOException("Too many redirects");
    }

    String metadata(String url) throws IOException {
        HttpURLConnection http = open(url, false);
        try (InputStream in = http.getInputStream()) {
            if (!http.getURL().toString().equals(url)) throw new IOException("Unexpected page");
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            byte[] buffer = new byte[16384];
            for (int n; (n = in.read(buffer)) != -1;) {
                checkCancelled();
                if (output.size() + n > 2 * 1024 * 1024) throw new IOException("Metadata too large");
                output.write(buffer, 0, n);
            }
            return new String(output.toByteArray(), StandardCharsets.UTF_8);
        } finally { http.disconnect(); }
    }

    AndroidRelease latestPage(AndroidRelease current) throws IOException {
        HttpURLConnection http = open(AndroidRelease.BASE + "latest", false);
        String finalUrl = http.getURL().toString();
        http.disconnect();
        String prefix = AndroidRelease.BASE + "tag/";
        AndroidRelease next = finalUrl.startsWith(prefix) ? AndroidRelease.parse(finalUrl.substring(prefix.length())) : null;
        if (next == null) throw new IOException("Missing tag");
        if (!next.newerThan(current)) return null;
        return next.readPage(metadata(AndroidRelease.BASE + "expanded_assets/" + next.tag)) ? next : null;
    }

    interface Progress { void update(String source, long done, long total); }

    void download(AndroidRelease release, File temp, Progress progress) throws IOException {
        for (int index = 0; index < SOURCES.length; ++index) {
            checkCancelled();
            String source = index == 0 ? "镜像一" : index == 1 ? "镜像二" : "GitHub";
            progress.update(source, 0, release.size);
            try {
                HttpURLConnection http = open(SOURCES[index] + release.url(), true);
                try {
                    long expected = http.getContentLengthLong();
                    if (expected > AndroidRelease.LIMIT || (expected > 0 && release.size > 0 && expected != release.size))
                        throw new IOException("Size mismatch");
                    if (release.size > 0) expected = release.size;
                    try (InputStream in = http.getInputStream(); FileOutputStream out = new FileOutputStream(temp)) {
                        MessageDigest sha = MessageDigest.getInstance("SHA-256");
                        byte[] buffer = new byte[65536];
                        long bytes = 0, last = 0;
                        for (int n; (n = in.read(buffer)) != -1;) {
                            checkCancelled();
                            bytes += n;
                            if (bytes > AndroidRelease.LIMIT || (expected > 0 && bytes > expected)) throw new IOException("Oversize");
                            sha.update(buffer, 0, n);
                            out.write(buffer, 0, n);
                            long now = System.nanoTime();
                            if (now - last > 150_000_000L || bytes == expected) {
                                progress.update(source, bytes, expected);
                                last = now;
                            }
                        }
                        if (expected > 0 && bytes != expected) throw new IOException("Incomplete APK");
                        StringBuilder hex = new StringBuilder();
                        for (byte value : sha.digest()) hex.append(Integer.toHexString((value & 255) | 256).substring(1));
                        if (!hex.toString().equalsIgnoreCase(release.digest)) throw new IOException("Checksum mismatch");
                        return;
                    }
                } finally { http.disconnect(); }
            } catch (NoSuchAlgorithmException impossible) {
                throw new IllegalStateException(impossible);
            } catch (IOException error) {
                temp.delete();
                if (index == SOURCES.length - 1) throw error;
            }
        }
    }
}
