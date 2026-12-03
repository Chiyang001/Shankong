'use strict';

const params = new URLSearchParams(location.hash.slice(1));
const labels = {
  control: ['远程控制中', '正在控制您的电脑', '控制时间'],
  view: ['远程查看中', '正在查看您的屏幕', '查看时间'],
};
const setText = (id, text) => { document.getElementById(id).textContent = text; };
const peer = params.get('peer') || '远程设备';
setText('notice-peer', peer);
document.getElementById('notice-peer').title = peer;
function setMode(mode) {
  if (mode !== 'view' && mode !== 'control') return;
  const [title, activity, timeLabel] = labels[mode];
  setText('notice-title', title);
  setText('notice-activity', activity);
  setText('notice-time-label', timeLabel);
}
setMode(params.get('mode'));
window.remoteNotice.onMode(setMode);

const clock = document.getElementById('notice-time');
const elapsedAtLoad = Math.max(0, Date.now() - (Number(params.get('started')) || Date.now()));
const loadedAt = performance.now();
function updateElapsed() {
  const seconds = Math.floor((elapsedAtLoad + performance.now() - loadedAt) / 1000);
  const next = `${Math.floor(seconds / 60)} 分 ${String(seconds % 60).padStart(2, '0')} 秒`;
  if (clock.textContent !== next) clock.textContent = next;
}
updateElapsed();
setInterval(updateElapsed, 250);
document.getElementById('notice-close').addEventListener('click', () => window.remoteNotice.dismiss());
document.getElementById('notice-stop').addEventListener('click', () => window.remoteNotice.stop());
