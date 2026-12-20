(() => {
  'use strict';

  function setup({ stage, video, frame, pictureBounds, releaseInputs, canScroll, scroll }) {
    const touches = new Map();
    let consuming = false;
    let gesture;
    let animation;
    let scale = 1;
    let offsetX = 0;
    let offsetY = 0;

    function setView(base, nextScale, x = 0, y = 0) {
      scale = nextScale;
      if (base) {
        stage.style.setProperty('--android-picture-width', `${base.width}px`);
        stage.style.setProperty('--android-picture-height', `${base.height}px`);
      }
      if (scale === 1) {
        offsetX = offsetY = 0;
        stage.style.removeProperty('--android-picture-transform');
        return;
      }
      const limitX = Math.max(0, (base.width * scale - base.viewport.width) / 2);
      const limitY = Math.max(0, (base.height * scale - base.viewport.height) / 2);
      offsetX = Math.max(-limitX, Math.min(limitX, x));
      offsetY = Math.max(-limitY, Math.min(limitY, y));
      stage.style.setProperty('--android-picture-transform', `translate(${offsetX}px, ${offsetY}px) scale(${scale})`);
    }

    function imageBounds(base = pictureBounds()) {
      if (!base) return null;
      // The media element spans the full picture, including the cropped parts outside the stage.
      const { left, top, width, height } = (video.hidden ? frame : video).getBoundingClientRect();
      return width && height ? { viewport: base.viewport, left, top, width, height } : null;
    }

    function syncBounds() {
      const base = pictureBounds();
      if (base) setView(base, scale, offsetX, offsetY);
    }
    new ResizeObserver(syncBounds).observe(stage);
    video.addEventListener('resize', syncBounds);
    const observer = new MutationObserver(syncBounds);
    for (const source of [video, frame]) observer.observe(source, { attributes: true, attributeFilter: ['hidden', 'width', 'height'] });
    syncBounds();

    function center([first, second]) {
      const a = touches.get(first), b = touches.get(second);
      return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, span: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) };
    }

    function beginGesture(base) {
      const pair = [...touches.keys()].slice(0, 2);
      gesture = undefined;
      if (pair.length < 2 || !base) return;
      const start = center(pair);
      const image = imageBounds(base);
      if (!image) return;
      gesture = { pair, start, scale, anchorX: (start.x - image.left) / image.width,
        anchorY: (start.y - image.top) / image.height };
    }

    function updateGesture() {
      animation = undefined;
      if (!gesture) return;
      const base = pictureBounds();
      if (!base) return;
      const current = center(gesture.pair);
      const { start } = gesture;
      if (!gesture.mode) {
        const spanChange = Math.abs(current.span - start.span);
        const travel = Math.hypot(current.x - start.x, current.y - start.y);
        if (spanChange >= 6 && spanChange >= travel) gesture.mode = 'zoom';
        else if (travel >= 8) gesture.mode = gesture.scale === 1 && canScroll() ? 'scroll' : 'zoom';
        else return;
      }
      if (gesture.mode === 'scroll') {
        const previous = gesture.last ?? start;
        if (current.x !== previous.x || current.y !== previous.y) scroll(current, previous.x - current.x, previous.y - current.y);
        gesture.last = current;
        return;
      }
      const nextScale = Math.max(1, Math.min(4, gesture.scale * current.span / start.span));
      const x = current.x - base.viewport.left - base.viewport.width / 2 - (gesture.anchorX - .5) * base.width * nextScale;
      const y = current.y - base.viewport.top - base.viewport.height / 2 - (gesture.anchorY - .5) * base.height * nextScale;
      setView(base, nextScale, x, y);
    }

    function consume(event) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return true;
    }

    function pointerDown(event) {
      if (event.pointerType !== 'touch') return false;
      const base = pictureBounds();
      if (!base && !consuming) return false;
      touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (!consuming && touches.size === 2) {
        // Release the first finger's pending tap or drag before using both for the local gesture.
        const pair = [...touches];
        releaseInputs();
        consuming = true;
        for (const [id, point] of pair) {
          touches.set(id, point);
          stage.setPointerCapture(id);
        }
      }
      if (!consuming) return false;
      stage.setPointerCapture(event.pointerId);
      if (touches.size === 2) beginGesture(base);
      return consume(event);
    }

    function pointerMove(event) {
      const point = touches.get(event.pointerId);
      if (!point) return false;
      point.x = event.clientX;
      point.y = event.clientY;
      if (!consuming) return false;
      if (gesture && animation === undefined) animation = requestAnimationFrame(updateGesture);
      return consume(event);
    }

    function pointerEnd(event) {
      if (event.type === 'lostpointercapture' && event.target !== stage) return false;
      if (!touches.has(event.pointerId)) return false;
      if (!consuming) {
        touches.delete(event.pointerId);
        return false;
      }
      if (gesture?.pair.includes(event.pointerId)) {
        cancelAnimationFrame(animation);
        animation = undefined;
        if (event.type === 'pointerup') {
          touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
          updateGesture();
        }
        gesture = undefined;
      }
      touches.delete(event.pointerId);
      if (!gesture) beginGesture(pictureBounds());
      if (!touches.size) consuming = false;
      return consume(event);
    }

    function cancel() {
      const captured = consuming ? [...touches.keys()] : [];
      touches.clear();
      consuming = false;
      gesture = undefined;
      cancelAnimationFrame(animation);
      animation = undefined;
      for (const id of captured) if (stage.hasPointerCapture(id)) stage.releasePointerCapture(id);
    }

    return { imageBounds, pointerDown, pointerMove, pointerEnd, cancel, reset() { cancel(); setView(pictureBounds(), 1); } };
  }

  globalThis.FlashAndroidViewerZoom = Object.freeze({ setup });
})();
