(() => {
  'use strict';

  function setup({ canOperate, onIdle, toast }) {
    const native = window.flashNative;
    const entry = document.getElementById('windows-terminal-open');
    let session;
    let viewer;

    function update() {
      entry.hidden = !session?.phase?.terminal?.available;
      entry.disabled = Boolean(viewer);
    }

    async function open() {
      const terminal = session?.phase?.terminal;
      if (viewer || !terminal?.available || !canOperate()) return;
      const current = viewer = { localId: crypto.randomUUID(), terminal, pendingInput: '' };
      update();
      try {
        const size = await native.openTerminalWindow(current.localId, session.deviceName || '远程电脑');
        if (viewer !== current) return;
        if (!size) throw new Error('无法打开系统 PowerShell 窗口。');
        const id = await terminal.create('PowerShell', size);
        if (viewer !== current) {
          if (terminal.available) await terminal.terminate(id);
          return;
        }
        current.remoteId = id;
        if (current.pendingInput) terminal.input(id, current.pendingInput);
        current.pendingInput = '';
      } catch (error) {
        if (viewer === current) {
          viewer = undefined;
          native.closeTerminalWindow(current.localId);
          update();
          onIdle?.();
          toast(error.message);
        }
      }
    }

    native.onTerminalWindowEvent(({ type, id, text }) => {
      const current = viewer;
      if (current?.localId !== id) return;
      if (type === 'closed') {
        viewer = undefined;
        update();
        if (current.remoteId) void current.terminal.terminate(current.remoteId).catch(() => {});
        onIdle?.();
      } else if (type === 'input' && canOperate()) {
        if (current.remoteId) current.terminal.input(current.remoteId, text);
        else current.pendingInput = (current.pendingInput + text).slice(0, 8192);
      }
    });
    entry.addEventListener('click', () => void open());

    function reset() {
      if (viewer) native.closeTerminalWindow(viewer.localId);
      viewer = session = undefined;
      update();
    }

    return {
      open,
      reset,
      receive(current, { type, detail }) {
        if (current.role !== 'controller') return;
        if (type === 'ready') {
          session = current;
          update();
        } else if (current === session) {
          if (type === 'closed') reset();
          else if (type === 'output' && viewer && (!viewer.remoteId || viewer.remoteId === detail.id)) {
            native.writeTerminalWindow(viewer.localId, detail.text);
          } else if (type === 'sessions' && viewer?.remoteId && !detail.some(item => item.id === viewer.remoteId)) {
            native.closeTerminalWindow(viewer.localId);
            viewer = undefined;
            update();
            onIdle?.();
          } else if (type === 'error') toast(detail.message);
        }
      },
    };
  }

  globalThis.FlashTerminalUi = { setup };
})();
