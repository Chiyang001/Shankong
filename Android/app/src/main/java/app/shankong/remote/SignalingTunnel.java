package app.shankong.remote;

import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Semaphore;

/** Forwards TLS intact for the signaling authority configured by the build. */
final class SignalingTunnel implements AutoCloseable {
    private final String host;
    private final int targetPort;
    private final String directHost;
    private final ServerSocket listener = new ServerSocket();
    private final ExecutorService workers = Executors.newCachedThreadPool();
    private final Semaphore slots = new Semaphore(16);
    private final Set<Socket> clients = ConcurrentHashMap.newKeySet();

    private final ConnectivityManager connectivity;

    SignalingTunnel(ConnectivityManager connectivity, String host, int targetPort, String directHost) throws IOException {
        this.connectivity = connectivity;
        this.host = host;
        this.targetPort = targetPort;
        this.directHost = directHost;
        listener.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0));
        workers.execute(() -> {
            while (!listener.isClosed()) {
                try {
                    Socket client = listener.accept();
                    if (!slots.tryAcquire()) { client.close(); continue; }
                    clients.add(client);
                    workers.execute(() -> serve(client));
                } catch (IOException | java.util.concurrent.RejectedExecutionException e) { break; }
            }
        });
    }

    int port() { return listener.getLocalPort(); }

    private Socket connect(String address) throws IOException {
        Network network = connectivity.getBoundNetworkForProcess();
        if (network == null) network = connectivity.getActiveNetwork();
        NetworkCapabilities caps = network == null ? null : connectivity.getNetworkCapabilities(network);
        if (caps == null || !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)) network = null;
        Socket peer = network == null ? new Socket(java.net.Proxy.NO_PROXY) : network.getSocketFactory().createSocket();
        try {
            InetAddress target = network == null ? InetAddress.getByName(address) : network.getByName(address);
            peer.connect(new InetSocketAddress(target, targetPort), 5000);
            return peer;
        } catch (IOException e) { peer.close(); throw e; }
    }

    private void serve(Socket client) {
        try (Socket local = client) {
            local.setSoTimeout(4000);
            InputStream in = local.getInputStream();
            ByteArrayOutputStream headers = new ByteArrayOutputStream();
            int ending = 0;
            while (headers.size() < 8192 && ending != 0x0d0a0d0a) {
                int next = in.read();
                if (next < 0) return;
                headers.write(next);
                ending = (ending << 8) | next;
            }
            if (ending != 0x0d0a0d0a || !headers.toString("US-ASCII").startsWith("CONNECT " + host + ":" + targetPort + " HTTP/1.")) return;
            try (Socket remote = connectSignaling()) {
                local.setSoTimeout(0);
                local.getOutputStream().write("HTTP/1.1 200 Connection Established\r\n\r\n".getBytes(StandardCharsets.US_ASCII));
                workers.execute(() -> {
                    try { copy(in, remote.getOutputStream()); remote.shutdownOutput(); }
                    catch (IOException ignored) { try { remote.close(); } catch (IOException closed) {} }
                });
                copy(remote.getInputStream(), local.getOutputStream());
            }
        } catch (IOException | java.util.concurrent.RejectedExecutionException ignored) {
        } finally { clients.remove(client); slots.release(); }
    }

    private Socket connectSignaling() throws IOException {
        if (!directHost.isEmpty() && !host.equals(directHost)) {
            try { return connect(directHost); } catch (IOException unavailable) { /* Fall back to DNS. */ }
        }
        return connect(host);
    }

    private static void copy(InputStream in, OutputStream out) throws IOException {
        byte[] data = new byte[16384];
        int n;
        while ((n = in.read(data)) != -1) out.write(data, 0, n);
    }

    public void close() {
        try { listener.close(); } catch (IOException ignored) {}
        for (Socket socket : clients) try { socket.close(); } catch (IOException ignored) {}
        workers.shutdownNow();
    }
}
