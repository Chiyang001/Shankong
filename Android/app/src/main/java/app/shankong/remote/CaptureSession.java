package app.shankong.remote;

import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

final class CaptureSession {
    interface Listener {
        void onCaptureReady(CaptureSession session);
        void onCaptureEnded(CaptureSession session, String error);
        void onCaptureFrame(CaptureSession session, String jpeg, int width, int height);
        void onCaptureAudio(CaptureSession session, String pcm);
    }

    final String id = UUID.randomUUID().toString();
    final Listener listener;
    final AtomicBoolean frameInFlight = new AtomicBoolean();
    final AtomicBoolean audioInFlight = new AtomicBoolean();

    volatile boolean ready;
    boolean sharePlaybackAudio;
    volatile boolean playbackAudioReady;
    volatile boolean active;
    volatile boolean frameConstrained;
    volatile boolean allowTouch;
    volatile boolean fullDisplay;
    volatile boolean stopped;
    boolean copyingText;

    CaptureSession(Listener listener) {
        this.listener = listener;
    }

    void deactivate() {
        active = false;
        allowTouch = false;
    }

    void invalidate() {
        stopped = true;
        deactivate();
    }
}
