(() => {
  'use strict';

  function controlChannel(session) {
    if (session?.role !== 'controller' || !session.control || session.clipboardViewOnly ||
        session.closed || !session.clipboardSupported || !session.phase?.connected) return null;
    const channel = session.phase.controlChannel;
    return channel?.readyState === 'open' ? channel : null;
  }

  function copy(session, sendRemoteKeys, toast) {
    const channel = controlChannel(session);
    if (!channel) return false;
    if (session.phase.clipboard?.ready) {
      void session.phase.clipboard.copy();
      return true;
    }
    if (!sendRemoteKeys || session.clipboardBridge) return false;
    void (async () => {
      try { await window.flashNative.prepareLegacyCopy(); }
      catch (error) { toast?.(error.message); }
      if (controlChannel(session) === channel) sendRemoteKeys(['ControlLeft', 'KeyC']);
    })();
    return true;
  }

  function paste(session, sendRemoteKeys, toast) {
    const channel = controlChannel(session);
    if (!channel) return false;
    if (session.phase.clipboard?.ready) {
      void session.phase.clipboard.paste();
      return true;
    }
    if (!sendRemoteKeys || session.clipboardBridge) return false;
    void (async () => {
      try {
        const text = await window.flashNative.readPasteText();
        if (controlChannel(session) !== channel) return;
        if (text) channel.send(JSON.stringify({ type: 'clipboard-paste', text }));
        else sendRemoteKeys(['ControlLeft', 'KeyV']);
      } catch (error) { toast?.(error.message); }
    })();
    return true;
  }

  globalThis.FlashAndroidClipboard = Object.freeze({ copy, paste });
})();
