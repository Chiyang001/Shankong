(() => {
  'use strict';

  function setup(mount, { send }) {
    let terminal;
    let screen;
    let gesture;
    let browsingClippedScreen = false;

    function cellHeight() {
      return (screen.querySelector('.xterm-screen')?.clientHeight ?? 0) / terminal.rows;
    }

    function cursorOffset(height, buffer) {
      return Math.max(0, Math.ceil((buffer.cursorY + 1) * height - mount.clientHeight));
    }

    function revealCursor() {
      if (!terminal || !mount.clientHeight || browsingClippedScreen || gesture?.scrolling) return;
      const buffer = terminal.buffer.active;
      if (buffer.viewportY !== buffer.baseY) return;
      mount.scrollTop = cursorOffset(cellHeight(), buffer);
    }

    function scrollHistory(delta) {
      const height = cellHeight();
      if (!height) return 0;
      const buffer = terminal.buffer.active;
      // With the keyboard open, the live grid can extend below the visible area.
      const liveOffset = cursorOffset(height, buffer);
      const end = buffer.baseY * height + liveOffset;
      const current = buffer.viewportY * height + mount.scrollTop;
      const next = Math.max(0, Math.min(end, current + delta));
      const line = Math.min(buffer.baseY, Math.floor(next / height));
      const offset = next - line * height;
      const atLiveGrid = line === buffer.baseY;
      browsingClippedScreen = atLiveGrid && next < end;
      if (line !== buffer.viewportY) terminal.scrollToLine(line);
      mount.scrollTop = atLiveGrid ? offset : 0;
      return atLiveGrid ? 0 : offset;
    }

    mount.addEventListener('touchstart', (event) => {
      gesture = terminal && event.touches.length === 1
        ? { y: event.touches[0].clientY, remainder: 0, scrolling: false }
        : undefined;
    }, { passive: true });
    mount.addEventListener('touchmove', (event) => {
      if (!gesture || event.touches.length !== 1) return;
      const y = event.touches[0].clientY;
      const delta = gesture.y - y;
      if (!gesture.scrolling && Math.abs(delta) < 6) return;
      gesture.scrolling = true;
      event.preventDefault();
      gesture.remainder = scrollHistory(delta + gesture.remainder);
      gesture.y = y;
    }, { passive: false });
    for (const type of ['touchend', 'touchcancel']) {
      mount.addEventListener(type, () => { gesture = undefined; }, { passive: true });
    }

    function prepare() {
      if (!terminal) {
        screen = document.createElement('div');
        screen.className = 'android-terminal-screen';
        // Keep the remote grid stable when the Android keyboard changes the visible area.
        screen.style.height = mount.clientHeight + 'px';
        screen.style.width = mount.clientWidth + 'px';
        mount.append(screen);
        terminal = new globalThis.Terminal({
          cursorStyle: 'block', cursorBlink: true, scrollback: 2500, overviewRuler: { width: 0 },
          fontFamily: '"Noto Sans Mono", "Roboto Mono", monospace', fontSize: 14, lineHeight: 1.18,
          theme: { background: '#000000', foreground: '#ededed', cursor: '#c6c6c6', selectionBackground: '#43526b' },
        });
        const fit = new globalThis.FitAddon.FitAddon();
        terminal.loadAddon(fit);
        terminal.open(screen);
        const size = fit.proposeDimensions();
        if (size) terminal.resize(Math.max(10, Math.min(400, size.cols)), Math.max(3, Math.min(180, size.rows)));
        const textarea = terminal.textarea;
        textarea.setAttribute('aria-label', 'PowerShell 命令输入');
        textarea.setAttribute('enterkeyhint', 'enter');
        // The input method sees the local textarea, while PowerShell owns the actual line.
        const imeAnchor = '\u200b'.repeat(128);
        function resetImeAnchor() {
          textarea.value = imeAnchor;
          textarea.setSelectionRange(imeAnchor.length, imeAnchor.length);
        }
        resetImeAnchor();
        textarea.addEventListener('focus', resetImeAnchor);
        terminal.onData(data => {
          if (document.activeElement === textarea && textarea.value !== imeAnchor &&
              (!textarea.value || (data === '\x7f' && imeAnchor.startsWith(textarea.value)))) resetImeAnchor();
          if (browsingClippedScreen) {
            browsingClippedScreen = false;
            revealCursor();
          }
          send(data);
        });
        terminal.onWriteParsed(revealCursor);
        terminal.onScroll(revealCursor);
      }
      return { cols: terminal.cols, rows: terminal.rows };
    }

    new ResizeObserver(() => {
      if (browsingClippedScreen && !cursorOffset(cellHeight(), terminal.buffer.active)) browsingClippedScreen = false;
      revealCursor();
    }).observe(mount);
    return {
      prepare,
      write(data) { terminal?.write(data); },
      reset() {
        terminal?.dispose();
        screen?.remove();
        terminal = screen = undefined;
        gesture = undefined;
        browsingClippedScreen = false;
        mount.scrollTop = 0;
      },
    };
  }

  globalThis.FlashAndroidTerminal = Object.freeze({ setup });
})();
