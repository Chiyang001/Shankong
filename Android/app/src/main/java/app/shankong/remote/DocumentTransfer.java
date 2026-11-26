package app.shankong.remote;

import android.app.Activity;
import android.content.ContentValues;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.content.pm.PackageManager;
import android.Manifest;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.util.Base64;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.MimeTypeMap;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.Locale;

final class DocumentTransfer {
    static final int CHUNK_SIZE = 48 * 1024;
    private static final int OPEN = 581;
    static final int DOWNLOAD_PERMISSION = 582;
    private final Activity activity;
    private ValueCallback<Uri[]> picker;
    private OutputStream staging;
    private File temporary;
    private String filename;
    private long expected;
    private long written;
    private MainActivity.BridgeReply saveReply;
    private boolean permissionRequested;

    DocumentTransfer(Activity activity) {
        this.activity = activity;
    }

    @SuppressWarnings("deprecation")
    void choose(ValueCallback<Uri[]> callback, WebChromeClient.FileChooserParams params) {
        if (picker != null || saveReply != null) {
            callback.onReceiveValue(null);
            return;
        }
        String[] filters = params.getAcceptTypes();
        if (filters == null) filters = new String[0];
        boolean images = false;
        boolean videos = false;
        for (String filter : filters) {
            if (filter == null) continue;
            images |= filter.contains("image/");
            videos |= filter.contains("video/");
        }
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE);
        if (images || videos) intent.putExtra(Intent.EXTRA_MIME_TYPES,
                images && videos ? new String[]{"image/*", "video/*"} : new String[]{images ? "image/*" : "video/*"});
        picker = callback;
        try {
            activity.startActivityForResult(intent, OPEN);
        } catch (ActivityNotFoundException error) {
            picker = null;
            callback.onReceiveValue(null);
        }
    }

    void begin(String name, long size) throws IOException {
        if (size < 0 || staging != null || saveReply != null || permissionRequested) throw new IOException();
        clearTemporary();
        filename = name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").trim();
        if (filename.length() > 200) filename = filename.substring(0, 200);
        if (filename.isEmpty() || ".".equals(filename) || "..".equals(filename)) filename = "闪控文件";
        expected = size;
        temporary = File.createTempFile("incoming-", ".part", activity.getCacheDir());
        staging = new FileOutputStream(temporary);
    }

    void write(String encoded) throws IOException {
        if (staging == null || encoded.isEmpty() || encoded.length() > CHUNK_SIZE * 4 / 3) throw new IOException();
        byte[] bytes = Base64.decode(encoded, Base64.NO_WRAP);
        if (bytes.length > CHUNK_SIZE || bytes.length > expected - written) throw new IOException();
        staging.write(bytes);
        written += bytes.length;
    }

    @SuppressWarnings("deprecation")
    void finish(MainActivity.BridgeReply reply) throws IOException {
        if (staging == null || written != expected || saveReply != null) throw new IOException();
        staging.close();
        staging = null;
        saveReply = reply;
        if (Build.VERSION.SDK_INT < 29 && activity.checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE)
                != PackageManager.PERMISSION_GRANTED) {
            permissionRequested = true;
            try {
                activity.requestPermissions(new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE}, DOWNLOAD_PERMISSION);
            } catch (RuntimeException error) {
                permissionRequested = false;
                saveReply = null;
                throw new IOException(error);
            }
            return;
        }
        publishDownload();
    }

    void storagePermission(boolean granted) {
        permissionRequested = false;
        if (saveReply == null || temporary == null) return;
        if (granted) publishDownload();
        else {
            MainActivity.BridgeReply reply = saveReply;
            saveReply = null;
            clearTemporary();
            reply.send(false, "保存到 Download 需要存储权限。");
        }
    }

    @SuppressWarnings("deprecation")
    private void publishDownload() {
        final File source = temporary;
        final String name = filename;
        final MainActivity.BridgeReply reply = saveReply;
        temporary = null;
        new Thread(() -> {
            Uri uri = null;
            File legacy = null;
            boolean saved = false;
            try {
                int dot = name.lastIndexOf('.');
                String suffix = dot > 0 ? name.substring(dot) : "";
                OutputStream destination;
                if (Build.VERSION.SDK_INT >= 29) {
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, name);
                    String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(
                            suffix.isEmpty() ? "" : suffix.substring(1).toLowerCase(Locale.ROOT));
                    values.put(MediaStore.Downloads.MIME_TYPE, mime == null ? "application/octet-stream" : mime);
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                    values.put(MediaStore.Downloads.IS_PENDING, 1);
                    uri = activity.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (uri == null) throw new IOException();
                    destination = activity.getContentResolver().openOutputStream(uri);
                } else {
                    File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                    if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException();
                    for (int n = 0; n < 10000; n++) {
                        File candidate = new File(dir, n == 0 ? name : name.substring(0, name.length() - suffix.length())
                                + " (" + n + ")" + suffix);
                        if (candidate.createNewFile()) { legacy = candidate; break; }
                    }
                    if (legacy == null) throw new IOException();
                    destination = new FileOutputStream(legacy);
                }
                try (OutputStream out = destination; FileInputStream in = new FileInputStream(source)) {
                    if (out == null) throw new IOException();
                    byte[] buffer = new byte[CHUNK_SIZE];
                    int count;
                    while ((count = in.read(buffer)) != -1) out.write(buffer, 0, count);
                }
                if (uri != null && Build.VERSION.SDK_INT >= 29) {
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.IS_PENDING, 0);
                    if (activity.getContentResolver().update(uri, values, null, null) != 1) throw new IOException();
                }
                saved = true;
            } catch (IOException | RuntimeException ignored) {
                if (uri != null) {
                    try { activity.getContentResolver().delete(uri, null, null); }
                    catch (RuntimeException cleanupFailure) { /* The pending entry remains unpublished. */ }
                }
                if (legacy != null) legacy.delete();
            } finally { source.delete(); }
            final boolean ok = saved;
            activity.runOnUiThread(() -> {
                if (saveReply != reply) return;
                saveReply = null;
                reply.send(ok, ok ? null : "无法保存到 Download。");
            });
        }, "flash-save-download").start();
    }

    boolean result(int request, int code, Intent data) {
        if (request == OPEN) {
            ValueCallback<Uri[]> callback = picker;
            picker = null;
            if (callback != null) {
                Uri[] result = WebChromeClient.FileChooserParams.parseResult(code, data);
                if (result != null) {
                    for (Uri uri : result) {
                        if (uri == null || !"content".equals(uri.getScheme())) { result = null; break; }
                    }
                }
                callback.onReceiveValue(result);
            }
            return true;
        }
        return false;
    }

    void clearTemporary() {
        if (staging != null) {
            try { staging.close(); } catch (IOException ignored) { }
            staging = null;
        }
        if (temporary != null) {
            temporary.delete();
            temporary = null;
        }
        expected = written = 0;
    }

    void cancel() {
        MainActivity.BridgeReply pending = temporary == null ? null : saveReply;
        if (pending != null) saveReply = null;
        clearTemporary();
        if (pending != null) pending.send(false, "文件传输已取消。");
    }

    void close() {
        if (picker != null) picker.onReceiveValue(null);
        picker = null;
        saveReply = null;
        clearTemporary();
    }
}
