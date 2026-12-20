package app.shankong.remote;

import android.app.Activity;
import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.PixelFormat;
import android.graphics.Point;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.Image;
import android.media.ImageReader;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioPlaybackCaptureConfiguration;
import android.media.AudioRecord;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.view.Display;

import androidx.annotation.RequiresApi;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;

public final class CaptureService extends Service {
    private static final String ACTION_START = "app.shankong.remote.START_CAPTURE";
    private static final String ACTION_STOP = "app.shankong.remote.STOP_CAPTURE";
    private static final String EXTRA_SESSION = "session";
    private static final String EXTRA_CONSENT = "consent";
    private static final String CHANNEL_ID = "screen-sharing";
    private static final int NOTIFICATION_ID = 1;
    private static final int MAX_FRAME_EDGE = 1440;
    private static final int MAX_JPEG_BYTES = 220 * 1024;
    private static final int FRAME_INTERVAL_MS = 31;
    private static final int CONSTRAINED_FRAME_INTERVAL_MS = 48;

    // Activity and service entry points both run on the main thread.
    private static CaptureSession pending;
    private static CaptureService running;

    static void start(Context context, CaptureSession session, Intent consent) {
        if (pending != null || running != null) {
            throw new IllegalStateException("屏幕共享服务正在结束，请稍候再试。");
        }
        Intent start = new Intent(context, CaptureService.class).setAction(ACTION_START)
                .putExtra(EXTRA_SESSION, session.id).putExtra(EXTRA_CONSENT, consent);
        pending = session;
        try {
            context.startForegroundService(start);
        } catch (RuntimeException error) {
            pending = null;
            throw error;
        }
    }

    static void stop(CaptureSession session) {
        session.invalidate();
        if (running != null && running.session == session) {
            running.endSession(null);
        }
        // A pending start still has to acknowledge the foreground service contract.
        // onStartCommand checks the invalidated session and stops it after doing so.
    }

    static void stopPlayback(CaptureSession session) {
        if (running != null && running.session == session && running.capture != null)
            running.capture.stopPlayback();
    }

    private final Handler main = new Handler(Looper.getMainLooper());
    private final BroadcastReceiver screenOff = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            endSession(null);
        }
    };
    private CaptureSession session;
    private CaptureWorker capture;
    private PowerManager.WakeLock sharingDisplay;
    private boolean screenOffRegistered;
    private boolean ending;

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            if (session != null && session.id.equals(intent.getStringExtra(EXTRA_SESSION))) {
                endSession(null);
            } else if (session == null) {
                stopSelf();
            }
            return START_NOT_STICKY;
        }

        if (pending == null || intent == null || !ACTION_START.equals(intent.getAction())
                || !pending.id.equals(intent.getStringExtra(EXTRA_SESSION))) {
            if (session == null) stopSelf();
            return START_NOT_STICKY;
        }

        session = pending;
        pending = null;
        running = this;
        try {
            enterForeground();
            if (session.stopped) {
                endSession(null);
                return START_NOT_STICKY;
            }
            registerScreenOff();
            Intent consent = readConsent(intent);
            if (consent == null) {
                endSession("缺少本次录屏授权，请重新发起共享。");
                return START_NOT_STICKY;
            }
            keepDisplayOn();
            capture = new CaptureWorker(session, consent);
            capture.start();
        } catch (RuntimeException error) {
            endSession("无法启动 Android 屏幕共享。");
        }
        return START_NOT_STICKY;
    }

    @SuppressWarnings("deprecation")
    private static Intent readConsent(Intent intent) {
        if (Build.VERSION.SDK_INT >= 33) return intent.getParcelableExtra(EXTRA_CONSENT, Intent.class);
        return intent.getParcelableExtra(EXTRA_CONSENT);
    }

    private void enterForeground() {
        NotificationManager notifications = getSystemService(NotificationManager.class);
        notifications.createNotificationChannel(new NotificationChannel(CHANNEL_ID,
                getString(R.string.projection_channel), NotificationManager.IMPORTANCE_LOW));
        PendingIntent open = PendingIntent.getActivity(this, 0,
                new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        PendingIntent stop = PendingIntent.getService(this, 1,
                new Intent(this, CaptureService.class).setAction(ACTION_STOP)
                        .putExtra(EXTRA_SESSION, session.id),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification notification = new Notification.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_screen_share)
                .setContentTitle(getString(R.string.projection_title))
                .setContentText(getString(R.string.projection_description))
                .setContentIntent(open)
                .setOngoing(true)
                .addAction(new Notification.Action.Builder(null, getString(R.string.stop_sharing), stop).build())
                .build();
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
    }

    private void registerScreenOff() {
        IntentFilter filter = new IntentFilter(Intent.ACTION_SCREEN_OFF);
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(screenOff, filter, Context.RECEIVER_NOT_EXPORTED);
        else registerReceiver(screenOff, filter);
        screenOffRegistered = true;
    }

    @android.annotation.SuppressLint("WakelockTimeout") // Held only for this foreground projection; released on every stop path.
    @SuppressWarnings("deprecation") // Activity window flags stop working when a shared app is in front.
    private void keepDisplayOn() {
        if (sharingDisplay == null) {
            sharingDisplay = getSystemService(PowerManager.class)
                    .newWakeLock(PowerManager.SCREEN_DIM_WAKE_LOCK, "Shankong:ScreenShare");
            sharingDisplay.setReferenceCounted(false);
        }
        if (!sharingDisplay.isHeld()) sharingDisplay.acquire();
    }

    private void releaseDisplay() {
        if (sharingDisplay != null && sharingDisplay.isHeld()) sharingDisplay.release();
    }

    private void endSession(String error) {
        if (ending || session == null) return;
        ending = true;
        session.invalidate();
        releaseDisplay();
        session.listener.onCaptureEnded(session, error);
        stopSelf();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        endSession(null);
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onDestroy() {
        releaseDisplay();
        if (screenOffRegistered) unregisterReceiver(screenOff);
        if (capture != null) capture.close();
        if (session != null && !ending) {
            session.invalidate();
            session.listener.onCaptureEnded(session, "屏幕共享服务已结束。");
        }
        if (running == this) running = null;
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    private final class CaptureWorker implements DisplayManager.DisplayListener {
        private final CaptureSession target;
        private final Intent consent;
        private final HandlerThread thread = new HandlerThread("shankong-capture");
        private final DisplayManager displays = getSystemService(DisplayManager.class);
        private final MediaProjectionManager projections = getSystemService(MediaProjectionManager.class);
        private final KeyguardManager keyguard = getSystemService(KeyguardManager.class);
        private final ByteArrayOutputStream compressed = new ByteArrayOutputStream(64 * 1024);

        private Handler worker;
        private MediaProjection projection;
        private MediaProjection.Callback projectionCallback;
        private VirtualDisplay virtualDisplay;
        private ImageReader reader;
        private Bitmap bitmap;
        private ByteBuffer packedPixels;
        private Point capturedSize;
        private Point confirmedContentSize;
        private long lastFrame;
        private boolean displayListenerRegistered;
        private AudioRecord playback;

        CaptureWorker(CaptureSession target, Intent consent) {
            this.target = target;
            this.consent = consent;
        }

        void start() {
            thread.start();
            worker = new Handler(thread.getLooper());
            worker.post(this::openProjection);
        }

        void close() {
            if (worker == null) return;
            worker.post(() -> {
                stopPlayback();
                if (displayListenerRegistered) displays.unregisterDisplayListener(this);
                if (virtualDisplay != null) virtualDisplay.release();
                if (reader != null) reader.close();
                if (bitmap != null) bitmap.recycle();
                if (projection != null) {
                    if (projectionCallback != null) projection.unregisterCallback(projectionCallback);
                    projection.stop();
                }
                thread.quitSafely();
            });
        }

        private void openProjection() {
            if (target.stopped) return;
            try {
                projection = projections.getMediaProjection(Activity.RESULT_OK, consent);
                if (projection == null) throw new IllegalStateException("Missing media projection");
                projectionCallback = new MediaProjection.Callback() {
                    @Override
                    public void onStop() {
                        target.invalidate();
                        main.post(() -> endSession(null));
                    }

                    @Override
                    public void onCapturedContentResize(int width, int height) {
                        if (!target.stopped && width > 0 && height > 0) {
                            confirmedContentSize = new Point(width, height);
                            resizeCaptureSafely(confirmedContentSize);
                        }
                    }
                };
                projection.registerCallback(projectionCallback, worker);
                Point size = displaySize();
                resizeCapture(size);
                if (Build.VERSION.SDK_INT < 34) target.fullDisplay = true;
                displays.registerDisplayListener(this, worker);
                displayListenerRegistered = true;
                if (target.sharePlaybackAudio && Build.VERSION.SDK_INT >= 29) openPlayback();
                target.ready = true;
                main.post(() -> {
                    if (!target.stopped) target.listener.onCaptureReady(target);
                });
            } catch (RuntimeException error) {
                target.invalidate();
                main.post(() -> endSession("系统未能开始录屏，请确认你已经允许共享屏幕。"));
            }
        }

        @RequiresApi(29)
        private void openPlayback() {
            if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return;
            AudioRecord record = null;
            try {
                AudioPlaybackCaptureConfiguration config = new AudioPlaybackCaptureConfiguration.Builder(projection)
                        .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                        .addMatchingUsage(AudioAttributes.USAGE_GAME)
                        .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
                        .build();
                AudioFormat format = new AudioFormat.Builder().setSampleRate(48000)
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setChannelMask(AudioFormat.CHANNEL_IN_STEREO).build();
                int minimum = AudioRecord.getMinBufferSize(48000, AudioFormat.CHANNEL_IN_STEREO,
                        AudioFormat.ENCODING_PCM_16BIT);
                if (minimum <= 0) return;
                record = new AudioRecord.Builder().setAudioPlaybackCaptureConfig(config)
                        .setAudioFormat(format).setBufferSizeInBytes(Math.max(minimum, 7680)).build();
                record.startRecording();
                if (record.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) {
                    record.release();
                    return;
                }
                synchronized (this) { playback = record; }
                target.playbackAudioReady = true;
                AudioRecord active = record;
                new Thread(() -> pumpPlayback(active), "shankong-playback-audio").start();
            } catch (RuntimeException error) {
                synchronized (this) {
                    if (record != null && playback == record) stopPlayback();
                    if (record != null) record.release();
                }
            }
        }

        private synchronized void stopPlayback() {
            if (playback == null) return;
            try { playback.stop(); }
            catch (IllegalStateException ignored) {}
            playback = null;
            target.playbackAudioReady = false;
        }

        private void pumpPlayback(AudioRecord record) {
            byte[] pcm = new byte[3840];
            try {
                while (!target.stopped) {
                    int read = record.read(pcm, 0, pcm.length);
                    if (read <= 0 || record.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) break;
                    int bytes = read - read % 4;
                    if (bytes == 0 || !target.active || keyguard.isDeviceLocked() ||
                            !target.audioInFlight.compareAndSet(false, true)) continue;
                    String data = Base64.encodeToString(pcm, 0, bytes, Base64.NO_WRAP);
                    main.post(() -> target.listener.onCaptureAudio(target, data));
                }
            } catch (IllegalStateException ignored) {
                // Revoking screen sharing can stop the audio input between reads.
            } finally {
                synchronized (this) {
                    if (playback == record) stopPlayback();
                    record.release();
                }
            }
        }

        private void resizeCapture(Point size) {
            target.fullDisplay = Build.VERSION.SDK_INT < 34 || size.equals(confirmedContentSize)
                    && size.equals(displaySize());
            if (!target.fullDisplay || (capturedSize != null && !size.equals(capturedSize))) {
                main.post(() -> {
                    if (!target.stopped) RemoteTouchService.clearScreenAnnotation();
                });
            }
            if (size.equals(capturedSize)) return;
            float scale = Math.min(1f, MAX_FRAME_EDGE / (float) Math.max(size.x, size.y));
            int width = Math.max(1, Math.round(size.x * scale));
            int height = Math.max(1, Math.round(size.y * scale));
            int density = getResources().getDisplayMetrics().densityDpi;
            ImageReader replacement = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 2);
            try {
                if (virtualDisplay == null) {
                    virtualDisplay = projection.createVirtualDisplay("闪控屏幕共享", width, height, density,
                            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                            replacement.getSurface(), null, worker);
                    if (virtualDisplay == null) throw new IllegalStateException("Missing virtual display");
                } else {
                    virtualDisplay.resize(width, height, density);
                    virtualDisplay.setSurface(replacement.getSurface());
                }
            } catch (RuntimeException error) {
                replacement.close();
                throw error;
            }
            if (reader != null) reader.close();
            if (bitmap != null) bitmap.recycle();
            reader = replacement;
            bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
            packedPixels = ByteBuffer.allocateDirect(width * height * 4);
            capturedSize = size;
            reader.setOnImageAvailableListener(this::onImage, worker);
        }

        @SuppressWarnings("deprecation")
        private Point displaySize() {
            Display display = displays.getDisplay(Display.DEFAULT_DISPLAY);
            if (display != null) {
                Point size = new Point();
                display.getRealSize(size);
                if (size.x > 0 && size.y > 0) return size;
            }
            DisplayMetrics fallback = getResources().getDisplayMetrics();
            return new Point(fallback.widthPixels, fallback.heightPixels);
        }

        @Override
        public void onDisplayChanged(int displayId) {
            if (displayId != Display.DEFAULT_DISPLAY || target.stopped) return;
            Point size = displaySize();
            if (Build.VERSION.SDK_INT >= 34) {
                target.fullDisplay = size.equals(confirmedContentSize);
            } else {
                resizeCaptureSafely(size);
            }
        }

        private void resizeCaptureSafely(Point size) {
            try {
                resizeCapture(size);
            } catch (RuntimeException error) {
                target.invalidate();
                main.post(() -> endSession("屏幕尺寸变化后无法继续共享，请重新连接。"));
            }
        }

        @Override
        public void onDisplayAdded(int displayId) {}

        @Override
        public void onDisplayRemoved(int displayId) {}

        private void onImage(ImageReader source) {
            if (source != reader) return;
            try (Image image = source.acquireLatestImage()) {
                long now = SystemClock.uptimeMillis();
                boolean constrained = target.frameConstrained;
                if (image == null || !target.active || target.stopped || keyguard.isDeviceLocked()
                        || now - lastFrame < (constrained ? CONSTRAINED_FRAME_INTERVAL_MS : FRAME_INTERVAL_MS)
                        || !target.frameInFlight.compareAndSet(false, true)) return;
                lastFrame = now;
                boolean delivered = false;
                try {
                    copyPixels(image);
                    compressed.reset();
                    int quality = constrained ? 62 : 76;
                    bitmap.compress(Bitmap.CompressFormat.JPEG, quality, compressed);
                    if (compressed.size() > MAX_JPEG_BYTES) {
                        compressed.reset();
                        bitmap.compress(Bitmap.CompressFormat.JPEG, quality - 16, compressed);
                    }
                    if (compressed.size() > 0 && compressed.size() <= MAX_JPEG_BYTES) {
                        String jpeg = Base64.encodeToString(compressed.toByteArray(), Base64.NO_WRAP);
                        int width = image.getWidth();
                        int height = image.getHeight();
                        main.post(() -> target.listener.onCaptureFrame(target, jpeg, width, height));
                        delivered = true;
                    }
                } finally {
                    if (!delivered) target.frameInFlight.set(false);
                }
            } catch (RuntimeException error) {
                target.invalidate();
                main.post(() -> endSession("读取 Android 屏幕时发生错误。"));
            }
        }

        private void copyPixels(Image image) {
            Image.Plane plane = image.getPlanes()[0];
            ByteBuffer pixels = plane.getBuffer();
            int stride = plane.getRowStride();
            int rowBytes = image.getWidth() * 4;
            if (plane.getPixelStride() != 4 || stride < rowBytes) {
                throw new IllegalStateException("Unexpected RGBA stride");
            }
            if (stride == rowBytes) {
                bitmap.copyPixelsFromBuffer(pixels);
                return;
            }
            packedPixels.clear();
            int start = pixels.position();
            int originalLimit = pixels.limit();
            for (int row = 0; row < image.getHeight(); row++) {
                int offset = start + row * stride;
                pixels.limit(originalLimit);
                pixels.position(offset);
                pixels.limit(offset + rowBytes);
                packedPixels.put(pixels);
            }
            packedPixels.flip();
            bitmap.copyPixelsFromBuffer(packedPixels);
        }
    }
}
