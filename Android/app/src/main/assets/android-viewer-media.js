(() => {
  'use strict';

  function setup({ stage, video, frame, inputPoint, imageBounds, onAnnotating, toast }) {
    const overlay = document.createElement('canvas');
    overlay.id = 'android-screen-annotation';
    overlay.hidden = true;
    overlay.setAttribute('aria-label', '画面批注画布');
    stage.append(overlay);
    const ink = overlay.getContext('2d');
    const remote = stage.closest('.remote');
    const exit = document.createElement('button');
    exit.id = 'android-finish-annotation';
    exit.type = 'button';
    exit.textContent = '结束批注';
    exit.hidden = true;
    exit.addEventListener('click', () => setAnnotation(false));
    remote.append(exit);

    const paths = [];
    let pointerId;
    let drawingFrame;
    let recording;
    let saving = false;
    let controls;

    function visibleFrame() {
      if (!video.hidden && video.videoWidth && video.readyState >= 2) return video;
      if (!frame.hidden && frame.width && frame.height) return frame;
      return null;
    }

    function sync() {
      const available = Boolean(visibleFrame());
      controls.capture.disabled = saving || Boolean(recording) || !available;
      controls.record.disabled = saving || (!recording && (!available || video.hidden || !video.srcObject || !window.MediaRecorder));
      controls.annotate.disabled = overlay.hidden && !available;
      controls.annotate.setAttribute('aria-pressed', String(!overlay.hidden));
      controls.clear.hidden = overlay.hidden;
      controls.record.textContent = recording ? '结束录制并保存' : '录制远程画面';
    }

    async function save(name, blob, label) {
      if (saving) return;
      saving = true;
      sync();
      try {
        if (!await window.flashNative.saveFile(name, await blob.arrayBuffer())) throw new Error('无法写入下载目录。');
        toast(`${label}已保存到下载目录。`);
      } catch (error) { toast(`${label}保存失败。${error.message}`); }
      finally { saving = false; sync(); }
    }

    function screenshot() {
      const source = visibleFrame();
      if (!source || saving || recording) return;
      const snapshot = document.createElement('canvas');
      snapshot.width = source.videoWidth ?? source.width;
      snapshot.height = source.videoHeight ?? source.height;
      try {
        snapshot.getContext('2d').drawImage(source, 0, 0);
        snapshot.toBlob(blob => {
          if (blob) void save('闪控截图.png', blob, '截图');
          else toast('无法保存当前画面。');
        }, 'image/png');
      } catch { toast('无法保存当前画面。'); }
    }

    function stopRecording() {
      if (recording?.recorder.state === 'recording') recording.recorder.stop();
    }

    function toggleRecording() {
      if (recording) { stopRecording(); return; }
      const source = video.srcObject;
      if (saving || !source || video.hidden || !visibleFrame() || !window.MediaRecorder) return;
      const format = ['video/webm', 'video/mp4'].find(type => MediaRecorder.isTypeSupported(type));
      if (!format) { toast('当前系统 WebView 不支持录制远程画面。'); return; }
      const tracks = source.getTracks().filter(track => track.readyState === 'live').map(track => track.clone());
      let recorder;
      try {
        recorder = new MediaRecorder(new MediaStream(tracks), { mimeType: format, videoBitsPerSecond: 1800000 });
        recorder.start(1000);
      } catch {
        for (const track of tracks) track.stop();
        toast('无法开始录制远程画面。');
        return;
      }

      const chunks = [];
      let bytes = 0;
      let failed = false;
      recording = { recorder, source };
      sync();
      recorder.addEventListener('dataavailable', ({ data }) => {
        if (bytes + data.size > 32 * 1024 * 1024) {
          failed = true;
          stopRecording();
          return;
        }
        if (data.size) chunks.push(data);
        bytes += data.size;
        if (bytes >= 30 * 1024 * 1024) stopRecording();
      });
      recorder.addEventListener('error', () => { failed = true; });
      recorder.addEventListener('stop', () => {
        for (const track of tracks) track.stop();
        recording = null;
        sync();
        if (failed || !bytes) { toast('录制未生成可保存的文件。'); return; }
        const extension = format === 'video/webm' ? 'webm' : 'mp4';
        void save(`闪控录屏.${extension}`, new Blob(chunks, { type: recorder.mimeType }), '录屏');
      }, { once: true });
    }

    function draw() {
      drawingFrame = undefined;
      if (overlay.hidden) return;
      const ratio = Math.min(2, window.devicePixelRatio || 1);
      const width = Math.round(overlay.clientWidth * ratio);
      const height = Math.round(overlay.clientHeight * ratio);
      if (!width || !height) return;
      const image = imageBounds();
      if (overlay.width !== width) overlay.width = width;
      if (overlay.height !== height) overlay.height = height;
      ink.clearRect(0, 0, width, height);
      ink.lineCap = ink.lineJoin = 'round';
      if (!image) return;
      const offsetX = (image.left - image.viewport.left) * ratio;
      const offsetY = (image.top - image.viewport.top) * ratio;
      for (const path of paths) {
        const [start] = path;
        ink.beginPath();
        ink.moveTo(offsetX + start.x * image.width * ratio, offsetY + start.y * image.height * ratio);
        for (const point of path) ink.lineTo(offsetX + point.x * image.width * ratio, offsetY + point.y * image.height * ratio);
        ink.lineWidth = 5 * ratio;
        ink.strokeStyle = '#191919';
        ink.stroke();
        ink.lineWidth = 2 * ratio;
        ink.strokeStyle = '#fff';
        ink.stroke();
      }
    }

    function refreshDrawing() {
      if (!overlay.hidden && drawingFrame === undefined) drawingFrame = requestAnimationFrame(draw);
    }

    function releaseStroke() {
      const captured = pointerId;
      pointerId = undefined;
      if (captured !== undefined && overlay.hasPointerCapture(captured)) overlay.releasePointerCapture(captured);
    }

    function clearDrawing() {
      releaseStroke();
      paths.length = 0;
      refreshDrawing();
    }

    function setAnnotation(active) {
      if (active === !overlay.hidden) return;
      releaseStroke();
      overlay.hidden = exit.hidden = !active;
      remote.classList.toggle('android-annotating', active);
      onAnnotating(active);
      refreshDrawing();
      sync();
    }

    // Intercept annotation pointers before the remote stage can forward them.
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'lostpointercapture', 'wheel', 'contextmenu']) {
      remote.addEventListener(type, event => {
        if (event.target !== overlay) return;
        event.stopPropagation();
        event.preventDefault();
        if (type === 'pointerdown' && pointerId === undefined && event.button === 0) {
          const point = inputPoint(event, true);
          if (!point) return;
          if (paths.length >= 60) paths.shift();
          paths.push([point]);
          pointerId = event.pointerId;
          overlay.setPointerCapture(pointerId);
        } else if (type === 'pointermove' && pointerId === event.pointerId) {
          const path = paths.at(-1);
          const point = inputPoint(event);
          if (!point || path.length >= 1500) return;
          path.push(point);
          refreshDrawing();
        } else if (pointerId === event.pointerId) releaseStroke();
      }, { capture: true, passive: false });
    }

    function bindControls(elements) {
      controls = elements;
      controls.capture.addEventListener('click', screenshot);
      controls.record.addEventListener('click', toggleRecording);
      controls.annotate.addEventListener('click', () => setAnnotation(overlay.hidden));
      controls.clear.addEventListener('click', clearDrawing);
      for (const event of ['loadeddata', 'playing', 'emptied', 'resize']) video.addEventListener(event, () => {
        if (recording && recording.source !== video.srcObject) stopRecording();
        sync();
        refreshDrawing();
      });
      const geometry = new MutationObserver(() => { sync(); refreshDrawing(); });
      for (const element of [video, frame]) geometry.observe(element, { attributes: true, attributeFilter: ['hidden', 'width', 'height'] });
      new ResizeObserver(refreshDrawing).observe(stage);
      sync();
    }

    function endSession() {
      stopRecording();
      setAnnotation(false);
      clearDrawing();
    }

    return { bindControls, endSession, refreshDrawing };
  }

  globalThis.FlashAndroidViewerMedia = Object.freeze({ setup });
})();
