package app.shankong.remote;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.PictureInPictureParams;
import android.content.ClipData;
import android.content.ClipDescription;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.util.Rational;
import android.view.Gravity;
import android.view.Surface;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebChromeClient;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.view.inputmethod.InputMethodManager;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.TextView;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.Set;

public final class MainActivity extends Activity implements CaptureSession.Listener {
    private static final String ASSET_HOST = "appassets.androidplatform.net";
    private static final String ASSET_ORIGIN = "https://" + ASSET_HOST;
    private static final String ENTRY_URL = ASSET_ORIGIN + "/assets/index.html";
    private static final int MAX_BRIDGE_MESSAGE = 8192;
    private static final int MAX_CLIPBOARD_TEXT = 8192;
    private static final int MAX_FILE_MESSAGE = DocumentTransfer.CHUNK_SIZE * 4 / 3 + 256;
    private static final int HOME_BACKGROUND = Color.rgb(243, 246, 252);
    private static final int DARK_HOME_BACKGROUND = Color.rgb(18, 26, 40);
    private static final int VIEWER_BACKGROUND = Color.rgb(11, 19, 33);
    private static final String APPEARANCE_KEY = "appearance_mode";
    private static final String PROXY_KEY = "network_proxy";
    private static final int CAPTURE_PERMISSION = 9201;
    private final AndroidUpdates updates = new AndroidUpdates(this);
    private static final int PLAYBACK_AUDIO_PERMISSION = 9202;

    private FrameLayout content;
    private SessionWebView page;
    private WebMessagePort bridge;
    private boolean bridgeFailed;
    private boolean debug;
    private boolean viewing;
    private boolean terminalOpen;
    private boolean viewerClipboard;
    private boolean viewerClipboardSync;
    private long viewerClipboardStartedAt;
    private long viewerClipboardSentAt;
    private final ClipboardManager.OnPrimaryClipChangedListener viewerClipListener = this::publishViewerClipboard;
    private DocumentTransfer files;
    private DirectNetwork directNetwork;
    private String appearanceMode;
    private CaptureSession capture;
    private long captureRequest = -1;
    private boolean awaitingCaptureConsent;
    private CaptureSession playbackPermissionSession;

    interface BridgeReply {
        void send(boolean value, String error);
    }

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        debug = (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        files = new DocumentTransfer(this);
        appearanceMode = getPreferences(MODE_PRIVATE).getString(APPEARANCE_KEY, "system");
        content = new FrameLayout(this);
        if (Build.VERSION.SDK_INT >= 35) {
            content.setOnApplyWindowInsetsListener((view, insets) -> {
                Insets safe = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                Insets keyboard = insets.getInsets(WindowInsets.Type.ime());
                view.setPadding(safe.left, safe.top, safe.right, Math.max(safe.bottom, keyboard.bottom));
                return insets;
            });
        }
        setContentView(content);
        setViewerMode(false, false, false);
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::handleBack);
        }
        try {
            directNetwork = new DirectNetwork(this);
            openPage();
        } catch (RuntimeException error) {
            ShankongApplication.record(this, "WebView startup", error);
            showWebViewError("请安装或更新 Android System WebView，再重新打开闪控。");
        }
    }

    private final class SessionWebView extends WebView {
        private boolean sharing;

        SessionWebView() { super(MainActivity.this); }

        void setSharing(boolean active) {
            if (sharing == active) return;
            sharing = active;
            onWindowVisibilityChanged(getWindowVisibility());
        }

        @Override
        protected void onWindowVisibilityChanged(int visibility) {
            // An authorized projection keeps using this WebRTC engine while other apps are on screen.
            super.onWindowVisibilityChanged(sharing ? View.VISIBLE : visibility);
        }

        @Override
        public InputConnection onCreateInputConnection(EditorInfo info) {
            InputConnection connection = super.onCreateInputConnection(info);
            if (viewing) info.imeOptions |= EditorInfo.IME_FLAG_NO_EXTRACT_UI | EditorInfo.IME_FLAG_NO_FULLSCREEN;
            return connection;
        }
    }

    @SuppressWarnings("deprecation")
    @SuppressLint("SetJavaScriptEnabled") // The packaged WebRTC client requires scripting. Navigation is blocked.
    private void openPage() {
        page = new SessionWebView();
        WebSettings settings = page.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setMixedContentMode(debug ? WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
                : WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        page.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        page.setBackgroundColor(surfaceColor());
        page.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (view == page && ENTRY_URL.equals(view.getUrl()) && hasWindowFocus()) files.choose(callback, params);
                else callback.onReceiveValue(null);
                return true;
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                request.deny();
            }
        });
        page.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                if (request.isForMainFrame() && request.hasGesture() &&
                        ("https://space.bilibili.com/404891612".equals(url) || "https://github.com/Chiyang001?tab=repositories".equals(url)
                        || "https://github.com/Chiyang001/Shankong/releases".equals(url))) {
                    try { startActivity(new Intent(Intent.ACTION_VIEW, request.getUrl())); }
                    catch (android.content.ActivityNotFoundException ignored) { android.widget.Toast.makeText(MainActivity.this, "设备上没有可打开链接的应用", android.widget.Toast.LENGTH_SHORT).show(); }
                }
                return true;
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return serveAsset(request.getUrl(), request.getMethod());
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (ENTRY_URL.equals(url) && view == page && bridge == null && !bridgeFailed) {
                    try {
                        attachBridge();
                        postAppearance();
                    } catch (RuntimeException error) {
                        ShankongApplication.record(MainActivity.this, "WebView bridge startup", error);
                        showWebViewError("此 WebView 无法初始化远程控制。请更新 Android System WebView。");
                    }
                }
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                ShankongApplication.record(MainActivity.this, "WebView renderer exited; crash=" + detail.didCrash(), null);
                showWebViewError("显示进程已退出。请关闭闪控并重新打开。");
                return true;
            }
        });
        content.addView(page, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT));
        WebView initializedPage = page;
        String proxy = getPreferences(MODE_PRIVATE).getString(PROXY_KEY, "");
        Runnable load = () -> {
            if (page == initializedPage) initializedPage.loadUrl(ENTRY_URL);
        };
        try { directNetwork.configureWebViewProxy(proxy, initializedPage::post, load); }
        catch (RuntimeException error) {
            ShankongApplication.record(this, "Applying WebView proxy on startup", error);
            directNetwork.configureWebViewProxy("", initializedPage::post, load);
        }
    }

    private WebResourceResponse serveAsset(Uri url, String method) {
        String path = url.getPath();
        if (!"GET".equals(method) || !"https".equals(url.getScheme()) || !ASSET_HOST.equals(url.getHost())
                || url.getPort() != -1 || path == null || !path.startsWith("/assets/")) return missingAsset();
        String asset = path.substring("/assets/".length());
        if (!asset.matches("[A-Za-z0-9_. /-]+")) return missingAsset();
        for (String part : asset.split("/", -1)) {
            if (part.isEmpty() || ".".equals(part) || "..".equals(part)) return missingAsset();
        }

        try {
            InputStream input = getAssets().open(asset);
            String mime = mimeType(asset);
            String encoding = mime.startsWith("text/") || mime.endsWith("javascript") ? "UTF-8" : null;
            String connect = debug ? "wss: ws://127.0.0.1:* ws://localhost:* ws://[::1]:*" : "wss:";
            // The terminal renderer generates a stylesheet for measured character cells.
            String policy = "default-src 'none'; script-src 'self'; style-src 'self'; style-src-elem 'self' 'unsafe-inline'; font-src 'self'; "
                    + "connect-src " + connect + "; img-src 'self' data: blob:; media-src blob:; "
                    + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
            Map<String, String> headers = new HashMap<>();
            headers.put("Content-Security-Policy", policy);
            headers.put("X-Content-Type-Options", "nosniff");
            headers.put("Referrer-Policy", "no-referrer");
            return new WebResourceResponse(mime, encoding, 200, "OK", headers, input);
        } catch (IOException missing) {
            return missingAsset();
        }
    }

    private static WebResourceResponse missingAsset() {
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found",
                java.util.Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
    }

    private static String mimeType(String asset) {
        if (asset.endsWith(".html")) return "text/html";
        if (asset.endsWith(".css")) return "text/css";
        if (asset.endsWith(".js")) return "application/javascript";
        if (asset.endsWith(".svg")) return "image/svg+xml";
        if (asset.endsWith(".png")) return "image/png";
        if (asset.endsWith(".webp")) return "image/webp";
        if (asset.endsWith(".woff2")) return "font/woff2";
        return "application/octet-stream";
    }

    private void attachBridge() {
        WebMessagePort[] ports = page.createWebMessageChannel();
        bridge = ports[0];
        bridge.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
            @Override
            public void onMessage(WebMessagePort port, WebMessage message) {
                if (port == bridge) handleMessage(message.getData());
            }
        });
        String announcement = debug ? "shankong-android-channel-debug" : "shankong-android-channel";
        page.postWebMessage(new WebMessage(announcement, new WebMessagePort[]{ports[1]}),
                Uri.parse(ASSET_ORIGIN));
    }

    private void handleMessage(String encoded) {
        if (encoded == null || encoded.length() > MAX_FILE_MESSAGE) return;
        JSONObject message;
        try {
            message = new JSONObject(encoded);
        } catch (JSONException ignored) {
            return;
        }
        long id = message.optLong("id", -1);
        String method = message.optString("method");
        if (encoded.length() > MAX_BRIDGE_MESSAGE && !"writeFileChunk".equals(method)
                && !"putClipboardText".equals(method) && !"pasteCaptureText".equals(method)) return;
        switch (method) {
            case "getNetworkProxy":
                respond(id, getPreferences(MODE_PRIVATE).getString(PROXY_KEY, ""), null);
                break;
            case "lanPaths":
                try { respond(id, directNetwork.lanPaths(message.optJSONArray("peers")), null); }
                catch (JSONException | RuntimeException ignored) { respond(id, null, null); }
                break;
            case "setNetworkProxy":
                setNetworkProxy(id, message.optString("value"));
                break;
            case "accessibilityReady":
                respond(id, RemoteTouchService.isConnected(), null);
                break;
            case "openAccessibility":
                if (hasWindowFocus()) startActivity(new Intent(android.provider.Settings.ACTION_ACCESSIBILITY_SETTINGS));
                respond(id, true, null);
                break;
            case "prepareCapture":
                prepareCapture(id, message.optBoolean("control"), message.optBoolean("playbackAudio"));
                break;
            case "setShareState":
                if (capture == null || !capture.ready || capture.stopped) {
                    respond(id, false, "本次屏幕共享授权已结束。");
                    break;
                }
                capture.active = message.optBoolean("active");
                page.setSharing(capture.active);
                if (!capture.active) {
                    RemoteTouchService.resetInput();
                    RemoteTouchService.clearScreenAnnotation();
                }
                RemoteTouchService.enableKeyboard(capture.active && capture.allowTouch);
                respond(id, true, null);
                break;
            case "stopCapture":
                stopCapture();
                respond(id, true, null);
                break;
            case "captureFrameAccepted":
                if (capture != null && capture.id.equals(message.optString("session"))) capture.frameInFlight.set(false);
                break;
            case "captureAudioAccepted":
                if (capture != null && capture.id.equals(message.optString("session"))) capture.audioInFlight.set(false);
                break;
            case "stopCaptureAudio":
                if (capture != null) CaptureService.stopPlayback(capture);
                break;
            case "captureFramePacing":
                if (capture != null && capture.active) capture.frameConstrained = message.optBoolean("constrained");
                break;
            case "captureInput":
                if (canControlCapture(capture)) {
                    JSONObject input = message.optJSONObject("input");
                    if (input != null) RemoteTouchService.dispatchInput(input);
                }
                break;
            case "screenAnnotationSupported":
                respond(id, capture != null && capture.active && capture.allowTouch && !capture.stopped
                        && RemoteTouchService.isConnected(), null);
                break;
            case "screenAnnotation":
                String action = message.optString("action");
                if ("clear".equals(action)) RemoteTouchService.clearScreenAnnotation();
                else if (canControlCapture(capture)) RemoteTouchService.paintScreenAnnotation(action, message.optJSONArray("points"));
                break;
            case "copyCaptureText":
                copyCaptureText(id);
                break;
            case "pasteCaptureText":
                pasteCaptureText(id, message);
                break;
            case "showCrashLogs":
                if (hasWindowFocus()) ShankongApplication.showLogs(this);
                respond(id, true, null);
                break;
            case "setAppearance":
                String mode = message.optString("mode");
                if (!"system".equals(mode) && !"light".equals(mode) && !"dark".equals(mode)) {
                    respond(id, false, "外观设置无效。");
                    break;
                }
                appearanceMode = mode;
                getPreferences(MODE_PRIVATE).edit().putString(APPEARANCE_KEY, mode).apply();
                applyAppearance();
                postAppearance();
                respond(id, true, null);
                break;
            case "showRemoteKeyboard":
                if (viewing && hasWindowFocus() && page != null) {
                    getSystemService(InputMethodManager.class).showSoftInput(page, InputMethodManager.SHOW_IMPLICIT);
                }
                respond(id, true, null);
                break;
            case "setViewerMode":
                setViewerMode(message.optBoolean("viewing"), message.optBoolean("immersive"),
                        message.optBoolean("landscape", true));
                respond(id, true, null);
                break;
            case "setTerminalMode":
                terminalOpen = message.optBoolean("open");
                applyAppearance();
                respond(id, true, null);
                break;
            case "backgroundApp":
                respond(id, hasWindowFocus() && moveTaskToBack(false), null);
                break;
            case "enterPictureInPicture":
                enterViewerPictureInPicture(id);
                break;
            case "flipViewer":
                flipViewer(id);
                break;
            case "deviceIdentity":
                deviceIdentity(id, message);
                break;
            case "getVersion":
                respond(id, BuildConfig.VERSION_NAME, null);
                break;
            case "checkUpdate":
                updates.check(id, getPreferences(MODE_PRIVATE).getString(PROXY_KEY, ""));
                break;
            case "downloadUpdate":
                updates.download(id, message.optString("version"), getPreferences(MODE_PRIVATE).getString(PROXY_KEY, ""));
                break;
            case "installUpdate":
                updates.install(id, false);
                break;
            case "cancelUpdate":
                updates.cancel();
                respond(id, true, null);
                break;
            case "getDefaultServer":
                respond(id, BuildConfig.SIGNAL_URL, null);
                break;
            case "getDeviceDetails":
                JSONObject details = new JSONObject();
                put(details, "name", Build.MODEL);
                String androidId = android.provider.Settings.Secure.getString(getContentResolver(), android.provider.Settings.Secure.ANDROID_ID);
                if (androidId != null && androidId.matches("[0-9a-fA-F]{16}") && !"9774d56d682e549c".equalsIgnoreCase(androidId))
                    put(details, "installationSource", androidId);
                put(details, "model", Build.MODEL);
                put(details, "formFactor", formFactor());
                put(details, "manufacturer", Build.MANUFACTURER);
                put(details, "androidVersion", Build.VERSION.RELEASE);
                respond(id, details, null);
                break;
            case "wakeDevice":
                wakeDevice(id, message.optString("mac"));
                break;
            case "beginFileSave":
            case "writeFileChunk":
            case "finishFileSave":
            case "cancelFileSave":
                saveFile(id, method, message);
                break;
            case "copyText":
                copyText(id, message.optString("text"));
                break;
            case "setViewerClipboard":
                setViewerClipboard(message.optBoolean("enabled"), message.optBoolean("sync"));
                respond(id, true, null);
                break;
            case "clipboardState":
            case "readClipboardText":
            case "putClipboardText":
                viewerClipboard(id, method, message);
                break;
            default:
                respond(id, false, "未知的 Android 操作。");
        }
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == AndroidUpdates.INSTALL_ACCESS) {
            updates.permissionResult();
            return;
        }
        if (request == CAPTURE_PERMISSION) {
            awaitingCaptureConsent = false;
            if (capture == null || capture.stopped) return;
            if (result != RESULT_OK || data == null) {
                onCaptureEnded(capture, "你已取消系统屏幕共享授权。");
                return;
            }
            try {
                CaptureService.start(this, capture, data);
            } catch (RuntimeException error) {
                onCaptureEnded(capture, "无法启动屏幕共享服务。");
            }
            return;
        }
        if (files != null) files.result(request, result, data);
    }

    private boolean canControlCapture(CaptureSession session) {
        return session != null && session == capture && session.active && session.allowTouch && session.fullDisplay
                && !session.stopped && !getSystemService(android.app.KeyguardManager.class).isDeviceLocked();
    }

    private void copyCaptureText(long id) {
        CaptureSession session = capture;
        if (!canControlCapture(session) || session.copyingText) {
            respond(id, null, "当前无法复制手机文字，请重试。");
            return;
        }
        session.copyingText = true;
        RemoteTouchService.copySelection(() -> canControlCapture(session), (text, error) -> {
            session.copyingText = false;
            respond(id, text, error);
        });
    }

    private void pasteCaptureText(long id, JSONObject message) {
        if (!canControlCapture(capture)) {
            respond(id, false, "当前无法在手机上粘贴，请重新连接。");
            return;
        }
        String text = message.has("text") ? message.optString("text") : null;
        if (text != null && !validClipboardText(text)) {
            respond(id, false, "手机仅支持粘贴不超过 8192 个字符的文本。");
            return;
        }
        try {
            if (!RemoteTouchService.pasteText(text)) {
                respond(id, false, "请先在手机上选中要粘贴的输入框。");
                return;
            }
            if (text != null) {
                try {
                    ClipboardManager clipboard = getSystemService(ClipboardManager.class);
                    clipboard.setPrimaryClip(ClipData.newPlainText("闪控远程剪贴板", text));
                } catch (SecurityException ignored) { /* Text has already been inserted into the active editor. */ }
            }
            respond(id, true, null);
        } catch (RuntimeException error) {
            respond(id, false, "手机暂时无法粘贴到当前输入框。");
        }
    }

    private void prepareCapture(long id, boolean control, boolean playbackAudio) {
        if (capture != null || awaitingCaptureConsent || playbackPermissionSession != null || !hasWindowFocus()) {
            respond(id, null, "请在手机前台确认本次共享请求。");
            return;
        }
        if (control && !RemoteTouchService.isConnected()) {
            respond(id, null, "请先在系统无障碍设置中开启闪控远程触控。");
            return;
        }
        capture = new CaptureSession(this);
        capture.allowTouch = control;
        captureRequest = id;
        if (playbackAudio && Build.VERSION.SDK_INT >= 29) {
            if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                playbackPermissionSession = capture;
                requestPermissions(new String[]{android.Manifest.permission.RECORD_AUDIO}, PLAYBACK_AUDIO_PERMISSION);
                return;
            }
            capture.sharePlaybackAudio = true;
        }
        requestProjection();
    }

    private void requestProjection() {
        try {
            android.media.projection.MediaProjectionManager manager =
                    getSystemService(android.media.projection.MediaProjectionManager.class);
            Intent consent = Build.VERSION.SDK_INT >= 34
                    ? manager.createScreenCaptureIntent(android.media.projection.MediaProjectionConfig.createConfigForDefaultDisplay())
                    : manager.createScreenCaptureIntent();
            awaitingCaptureConsent = true;
            startActivityForResult(consent, CAPTURE_PERMISSION);
        } catch (RuntimeException error) {
            awaitingCaptureConsent = false;
            onCaptureEnded(capture, "无法打开系统屏幕共享授权。");
        }
    }

    private void setNetworkProxy(long id, String proxy) {
        try {
            if (!proxy.isEmpty() && !"direct".equals(proxy)) {
                java.net.URI address = java.net.URI.create(proxy);
                if (address.getHost() == null || address.getPort() < 1 || address.getPort() > 65535 ||
                        address.getUserInfo() != null || address.getQuery() != null || address.getFragment() != null ||
                        !"".equals(address.getPath()) ||
                        !("http".equals(address.getScheme()) || "socks5".equals(address.getScheme()))) {
                    throw new IllegalArgumentException("Invalid proxy endpoint");
                }
            }
            if (!hasWindowFocus() || capture != null || viewing) throw new IllegalStateException("Session active");
            directNetwork.configureWebViewProxy(proxy, page::post, () -> {
                getPreferences(MODE_PRIVATE).edit().putString(PROXY_KEY, proxy).apply();
                respond(id, true, null);
            });
        } catch (RuntimeException error) {
            respond(id, false, "无法设置代理，请检查地址或更新系统 WebView。");
        }
    }

    private String formFactor() {
        return getResources().getConfiguration().smallestScreenWidthDp >= 600 ? "tablet" : "phone";
    }

    @Override
    public void onCaptureReady(CaptureSession session) {
        if (capture != session || session.stopped) return;
        JSONObject source = new JSONObject();
        put(source, "id", session.id);
        put(source, "keyboard", Build.VERSION.SDK_INT >= 33 && session.allowTouch);
        put(source, "playbackAudio", session.playbackAudioReady);
        respond(captureRequest, source, null);
        captureRequest = -1;
    }

    @Override
    public void onCaptureEnded(CaptureSession session, String error) {
        if (capture != session) return;
        boolean preparing = captureRequest != -1;
        if (preparing) respond(captureRequest, null, error == null ? "共享已结束。" : error);
        stopCapture();
        if (!preparing) {
            JSONObject message = event("capture-ended");
            put(message, "message", error == null ? "手机已结束屏幕共享。" : error);
            post(message);
        }
    }

    @Override
    public void onCaptureFrame(CaptureSession session, String jpeg, int width, int height) {
        if (capture != session || !session.active || session.stopped || bridge == null) {
            session.frameInFlight.set(false);
            return;
        }
        JSONObject message = event("capture-frame");
        put(message, "session", session.id);
        put(message, "data", jpeg);
        post(message);
    }

    @Override
    public void onCaptureAudio(CaptureSession session, String pcm) {
        if (capture != session || !session.active || session.stopped || !session.playbackAudioReady || bridge == null) {
            session.audioInFlight.set(false);
            return;
        }
        JSONObject message = event("capture-audio");
        put(message, "session", session.id);
        put(message, "data", pcm);
        post(message);
    }

    private void stopCapture() {
        CaptureSession previous = capture;
        capture = null;
        if (captureRequest != -1) respond(captureRequest, null, "屏幕共享已结束。");
        captureRequest = -1;
        if (previous != null) CaptureService.stop(previous);
        if (page != null) page.setSharing(false);
        RemoteTouchService.clearScreenAnnotation();
        RemoteTouchService.resetInput();
        RemoteTouchService.enableKeyboard(false);
    }

    @Override
    public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(request, permissions, results);
        if (request == PLAYBACK_AUDIO_PERMISSION) {
            CaptureSession target = playbackPermissionSession;
            playbackPermissionSession = null;
            if (target != null && capture == target && !target.stopped) {
                target.sharePlaybackAudio = results.length > 0 && results[0] == android.content.pm.PackageManager.PERMISSION_GRANTED;
                requestProjection();
            }
            return;
        }
        if (request == DocumentTransfer.DOWNLOAD_PERMISSION && files != null)
            files.storagePermission(results.length > 0 && results[0] == android.content.pm.PackageManager.PERMISSION_GRANTED);
    }

    private void deviceIdentity(long id, JSONObject message) {
        String scope = message.optString("scope", "");
        if (scope.isEmpty() || scope.length() > 4096) { respond(id, null, "设备信息无效。"); return; }
        android.content.SharedPreferences storage = getSharedPreferences("device-identities", MODE_PRIVATE);
        try {
            String saved = storage.getString(scope, null);
            JSONObject existing = saved == null ? null : new JSONObject(saved);
            JSONObject candidate = message.optJSONObject("candidate");
            if (existing != null && !existing.getString("id").equals(message.optString("replaceId"))) {
                respond(id, existing, null);
            } else if (candidate == null) {
                respond(id, existing, null);
            } else if (candidate.getString("id").matches("[A-Za-z0-9_-]{22}")
                    && candidate.has("publicKey") && candidate.getJSONObject("privateKey").has("d")
                    && storage.edit().putString(scope, candidate.toString()).commit()) {
                respond(id, candidate, null);
            } else { respond(id, null, "无法保存本机设备身份。"); }
        } catch (JSONException error) { respond(id, null, "无法读取本机设备身份。"); }
    }

    private void saveFile(long id, String method, JSONObject message) {
        try {
            switch (method) {
                case "beginFileSave":
                    files.begin(message.optString("name"), message.optLong("size", -1L));
                    break;
                case "writeFileChunk":
                    files.write(message.optString("data"));
                    break;
                case "finishFileSave":
                    files.finish((value, error) -> respond(id, value, error));
                    return;
                case "cancelFileSave":
                    files.cancel();
                    break;
            }
            respond(id, true, null);
        } catch (IOException | IllegalArgumentException | SecurityException error) {
            files.clearTemporary();
            respond(id, false, "无法保存文件，请检查存储空间后重试。");
        }
    }

    private void wakeDevice(long id, String mac) {
        if (!hasWindowFocus() || !mac.matches("(?i)[0-9a-f]{12}")) {
            respond(id, false, "请填写正确的网卡 MAC 地址。");
            return;
        }
        new Thread(() -> {
            boolean sent = false;
            byte[] packet = new byte[102];
            java.util.Arrays.fill(packet, 0, 6, (byte) 0xff);
            for (int index = 0; index < 96; index++) {
                int start = index % 6 * 2;
                packet[6 + index] = (byte) Integer.parseInt(mac.substring(start, start + 2), 16);
            }
            try (DatagramSocket socket = new DatagramSocket()) {
                socket.setBroadcast(true);
                Set<InetAddress> broadcasts = new LinkedHashSet<>();
                Enumeration<NetworkInterface> adapters = NetworkInterface.getNetworkInterfaces();
                while (adapters != null && adapters.hasMoreElements()) {
                    NetworkInterface adapter = adapters.nextElement();
                    if (!adapter.isUp() || adapter.isLoopback()) continue;
                    for (InterfaceAddress address : adapter.getInterfaceAddresses()) {
                        if (address.getBroadcast() != null) broadcasts.add(address.getBroadcast());
                    }
                }
                for (InetAddress destination : broadcasts) {
                    try {
                        socket.send(new DatagramPacket(packet, packet.length, destination, 9));
                        sent = true;
                    } catch (IOException ignored) { }
                }
            } catch (IOException | SecurityException ignored) { }
            boolean result = sent;
            runOnUiThread(() -> respond(id, result, result ? null : "请连接与电脑相同的局域网再重试。"));
        }, "flash-lan-wake").start();
    }

    @Override
    public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        applyAppearance();
        postAppearance();
    }

    @Override
    public void onPictureInPictureModeChanged(boolean inPicture, Configuration configuration) {
        super.onPictureInPictureModeChanged(inPicture, configuration);
        syncViewerWifiLatency();
        JSONObject message = event("picture-in-picture");
        put(message, "active", inPicture);
        post(message);
    }

    private void enterViewerPictureInPicture(long id) {
        if (viewing && hasWindowFocus()
                && getPackageManager().hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)) {
            try {
                PictureInPictureParams params = new PictureInPictureParams.Builder()
                        .setAspectRatio(new Rational(16, 9)).build();
                if (enterPictureInPictureMode(params)) {
                    respond(id, true, null);
                    return;
                }
            } catch (IllegalStateException ignored) {
                // The activity can lose focus while requesting picture-in-picture.
            }
        }
        respond(id, false, "当前设备无法打开小窗，请检查系统画中画权限。");
    }

    private boolean darkAppearance() {
        int nightMode = getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        return "dark".equals(appearanceMode) || ("system".equals(appearanceMode)
                && nightMode == Configuration.UI_MODE_NIGHT_YES);
    }

    private int surfaceColor() {
        if (terminalOpen) return Color.BLACK;
        if (viewing) return VIEWER_BACKGROUND;
        return darkAppearance() ? DARK_HOME_BACKGROUND : HOME_BACKGROUND;
    }

    private void postAppearance() {
        JSONObject message = event("appearance");
        put(message, "mode", appearanceMode);
        put(message, "formFactor", formFactor());
        put(message, "dark", darkAppearance());
        post(message);
    }

    @SuppressWarnings("deprecation")
    private void applyAppearance() {
        int background = surfaceColor();
        content.setBackgroundColor(background);
        if (page != null) page.setBackgroundColor(background);
        getWindow().setStatusBarColor(background);
        getWindow().setNavigationBarColor(background);
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller == null) return;
            int lightBars = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                    | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            controller.setSystemBarsAppearance(viewing || terminalOpen || darkAppearance() ? 0 : lightBars, lightBars);
        } else {
            View decor = getWindow().getDecorView();
            int lightBars = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            int visibility = decor.getSystemUiVisibility() & ~lightBars;
            decor.setSystemUiVisibility(viewing || terminalOpen || darkAppearance() ? visibility : visibility | lightBars);
        }
    }

    private void handleBack() {
        if (bridge == null) moveTaskToBack(false);
        else post(event("back"));
    }

    @Override
    @SuppressLint("GestureBackNavigation") // Handles Android 12 and earlier; newer versions use the platform dispatcher.
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (Build.VERSION.SDK_INT < 33) handleBack();
        else super.onBackPressed();
    }

    @SuppressWarnings("deprecation")
    private void setViewerMode(boolean viewing, boolean immersive, boolean landscape) {
        boolean wasViewing = this.viewing;
        this.viewing = viewing;
        if (viewing) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        syncViewerWifiLatency();
        applyAppearance();
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller != null) {
                if (viewing && immersive) {
                    controller.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                    controller.hide(WindowInsets.Type.systemBars());
                } else controller.show(WindowInsets.Type.systemBars());
            }
        } else {
            int fullscreen = View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY;
            View decor = getWindow().getDecorView();
            int current = decor.getSystemUiVisibility();
            decor.setSystemUiVisibility(viewing && immersive ? current | fullscreen : current & ~fullscreen);
        }

        int orientation = ActivityInfo.SCREEN_ORIENTATION_PORTRAIT;
        if (viewing) {
            orientation = landscape ? getPreferences(MODE_PRIVATE).getInt("landscapeDirection",
                    ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE) : ActivityInfo.SCREEN_ORIENTATION_USER;
        }
        if (getRequestedOrientation() != orientation) setRequestedOrientation(orientation);
        if (viewing && !wasViewing) publishViewerClipboard();
    }

    @SuppressWarnings("deprecation")
    private void flipViewer(long id) {
        if (!viewing || getResources().getConfiguration().orientation != Configuration.ORIENTATION_LANDSCAPE) {
            respond(id, false, "请进入横屏画面后再翻转。");
            return;
        }
        int rotation = getWindowManager().getDefaultDisplay().getRotation();
        boolean reversed = rotation == Surface.ROTATION_180 || rotation == Surface.ROTATION_270;
        int direction = reversed ? ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE : ActivityInfo.SCREEN_ORIENTATION_REVERSE_LANDSCAPE;
        getPreferences(MODE_PRIVATE).edit().putInt("landscapeDirection", direction).apply();
        setRequestedOrientation(direction);
        respond(id, true, null);
    }

    private void copyText(long id, String text) {
        if (!hasWindowFocus() || text.isEmpty() || text.length() > 1024) {
            respond(id, false, "请在闪控界面复制有效的连接信息。");
            return;
        }
        ClipboardManager clipboard = getSystemService(ClipboardManager.class);
        ClipData clip = ClipData.newPlainText("闪控连接信息", text);
        if (Build.VERSION.SDK_INT >= 33) {
            android.os.PersistableBundle extras = new android.os.PersistableBundle();
            extras.putBoolean(android.content.ClipDescription.EXTRA_IS_SENSITIVE, true);
            clip.getDescription().setExtras(extras);
        }
        clipboard.setPrimaryClip(clip);
        respond(id, true, null);
    }

    private static String clipboardStamp(ClipboardManager clipboard) {
        ClipDescription description = clipboard.getPrimaryClipDescription();
        return Long.toString(description == null ? 0 : description.getTimestamp());
    }

    private static boolean validClipboardText(String text) {
        return !text.isEmpty() && text.length() <= MAX_CLIPBOARD_TEXT && text.indexOf('\0') < 0;
    }

    private void setViewerClipboard(boolean enabled, boolean sync) {
        viewerClipboard = enabled;
        boolean syncing = enabled && sync;
        if (viewerClipboardSync == syncing) return;
        ClipboardManager clipboard = getSystemService(ClipboardManager.class);
        viewerClipboardSync = syncing;
        if (syncing) {
            viewerClipboardStartedAt = System.currentTimeMillis();
            viewerClipboardSentAt = -1;
            clipboard.addPrimaryClipChangedListener(viewerClipListener);
        } else clipboard.removePrimaryClipChangedListener(viewerClipListener);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        syncViewerWifiLatency();
        if (hasFocus) publishViewerClipboard();
    }

    private void syncViewerWifiLatency() {
        if (directNetwork != null) directNetwork.setViewerWifiLatency(viewing && hasWindowFocus() && !isInPictureInPictureMode());
    }

    private void publishViewerClipboard() {
        if (!viewerClipboardSync || !viewing || !hasWindowFocus() || isInPictureInPictureMode()) return;
        ClipboardManager clipboard = getSystemService(ClipboardManager.class);
        try {
            ClipDescription info = clipboard.getPrimaryClipDescription();
            if (info == null || info.getTimestamp() < viewerClipboardStartedAt || info.getTimestamp() == viewerClipboardSentAt ||
                    "闪控远程剪贴板".contentEquals(info.getLabel() == null ? "" : info.getLabel()) ||
                    info.getExtras() != null && info.getExtras().getBoolean("android.content.extra.IS_SENSITIVE")) return;
            ClipData clip = clipboard.getPrimaryClip();
            if (clip == null || clip.getItemCount() != 1 || clip.getDescription().getTimestamp() != info.getTimestamp()) return;
            CharSequence item = clip.getItemAt(0).getText();
            if (item == null || item.length() > MAX_CLIPBOARD_TEXT) return;
            String text = item.toString();
            if (!validClipboardText(text)) return;
            viewerClipboardSentAt = clip.getDescription().getTimestamp();
            JSONObject message = event("viewer-clipboard-text");
            put(message, "text", text);
            post(message);
        } catch (SecurityException ignored) { /* Android only exposes the clipboard while this window has input focus. */ }
    }

    private void viewerClipboard(long id, String method, JSONObject message) {
        if (!viewerClipboard || !viewing || !hasWindowFocus() || isInPictureInPictureMode()) {
            respond(id, null, "请在远程控制界面使用剪贴板。");
            return;
        }
        ClipboardManager clipboard = getSystemService(ClipboardManager.class);
        try {
            switch (method) {
                case "clipboardState":
                    respond(id, clipboardStamp(clipboard), null);
                    break;
                case "readClipboardText":
                    ClipData clip = clipboard.getPrimaryClip();
                    CharSequence item = clip != null && clip.getItemCount() > 0 ? clip.getItemAt(0).getText() : null;
                    if (item == null && clip != null) {
                        respond(id, null, "手机剪贴板仅支持文本。文件和图片可以通过文件传输发送。");
                    } else if (item != null && (item.length() > MAX_CLIPBOARD_TEXT || item.toString().indexOf('\0') >= 0)) {
                        respond(id, null, "单次跨设备粘贴最多支持 8192 个字符。");
                    } else {
                        respond(id, item == null ? null : item.toString(), null);
                    }
                    break;
                case "putClipboardText":
                    String text = message.optString("text");
                    String expected = message.optString("stamp");
                    if (text.isEmpty() || text.length() > MAX_CLIPBOARD_TEXT || text.indexOf('\0') >= 0
                            || !expected.equals(clipboardStamp(clipboard))) {
                        respond(id, false, null);
                        return;
                    }
                    clipboard.setPrimaryClip(ClipData.newPlainText("闪控远程剪贴板", text));
                    respond(id, true, null);
                    break;
            }
        } catch (SecurityException error) {
            respond(id, null, "系统暂时无法访问剪贴板。");
        }
    }

    boolean isRemoteBusy() {
        return capture != null || viewing || terminalOpen || awaitingCaptureConsent;
    }

    boolean canUpdate() { return hasWindowFocus() && !isRemoteBusy(); }

    void updateProgress(String source, long bytes, long total) {
        JSONObject message = event("update-progress");
        put(message, "source", source);
        put(message, "bytes", bytes);
        put(message, "total", total);
        post(message);
    }

    void respond(long id, Object value, String error) {
        if (id <= 0) return;
        JSONObject response = event("reply");
        put(response, "id", id);
        put(response, "value", value);
        put(response, "error", error);
        post(response);
    }

    private static JSONObject event(String type) {
        JSONObject event = new JSONObject();
        put(event, "type", type);
        return event;
    }

    private static void put(JSONObject output, String key, Object value) {
        try {
            output.put(key, value);
        } catch (JSONException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    private void post(JSONObject message) {
        if (bridge == null) return;
        try {
            bridge.postMessage(new WebMessage(message.toString()));
        } catch (IllegalStateException error) {
            closeBridge();
        }
    }

    private void closeBridge() {
        WebMessagePort previous = bridge;
        bridge = null;
        if (previous != null) previous.close();
    }

    private void showWebViewError(String message) {
        bridgeFailed = true;
        stopCapture();
        if (files != null) files.close();
        closeBridge();
        if (page != null) {
            content.removeView(page);
            page.destroy();
            page = null;
        }
        TextView error = new TextView(this);
        error.setText(message);
        error.setTextColor(viewing || darkAppearance() ? Color.WHITE : Color.rgb(23, 23, 23));
        error.setTextSize(16);
        error.setGravity(Gravity.CENTER);
        error.setPadding(24, 24, 24, 24);
        android.widget.LinearLayout recovery = new android.widget.LinearLayout(this);
        recovery.setOrientation(android.widget.LinearLayout.VERTICAL);
        recovery.setGravity(Gravity.CENTER);
        android.widget.Button logs = new android.widget.Button(this);
        logs.setText("崩溃日志");
        logs.setOnClickListener(view -> ShankongApplication.showLogs(this));
        recovery.addView(error);
        recovery.addView(logs);
        content.addView(recovery, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT));
    }

    @Override
    protected void onDestroy() {
        updates.close();
        setViewerClipboard(false, false);
        stopCapture();
        if (files != null) files.close();
        closeBridge();
        if (page != null) {
            content.removeView(page);
            page.destroy();
            page = null;
        }
        if (directNetwork != null) directNetwork.close();
        super.onDestroy();
    }
}
