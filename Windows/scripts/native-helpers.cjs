'use strict';

function nativeHelpers(win7, includeLauncher) {
  return [
    'FlashInput', 'FlashClipboard', 'FlashDirectSocket', 'FlashScreen', 'FlashAudio', 'FlashIdentity', 'FlashUpdate',
    ...(win7 ? ['FlashWin7'] : ['FlashTerminal', 'FlashTerminalViewer', 'FlashDisplay']),
    ...(includeLauncher ? ['FlashLogin'] : []),
  ];
}

module.exports = { nativeHelpers };
