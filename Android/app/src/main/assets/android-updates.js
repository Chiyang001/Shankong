globalThis.FlashAndroidUpdates = Object.freeze({ setup({ native, isBusy }) {
  const $ = name => document.getElementById('update-' + name);
  const dialog = $('dialog');
  const key = 'flash.android.disableUpdatePrompts';
  let release, checking, deferred, timer, state, attempt = 0;
  try { $('remind').checked = localStorage.getItem(key) !== '1'; } catch { /* storage disabled */ }

  function reminders(enabled) {
    $('remind').checked = enabled;
    $('ignore').checked = !enabled;
    try { localStorage.setItem(key, enabled ? '0' : '1'); } catch { /* use session preference */ }
  }
  $('remind').onchange = () => reminders($('remind').checked);
  $('ignore').onchange = () => reminders(!$('ignore').checked);

  function status(text) {
    $('status').hidden = !text;
    $('status').textContent = text;
  }

  function display(next, title, message) {
    state = next;
    $('heading').textContent = title;
    $('message').textContent = message;
    $('transfer').hidden = state !== 'downloading';
    $('opt-out').hidden = state !== 'offer';
    $('now').hidden = !release.downloadable || state === 'downloading' || state === 'installing';
    $('page').hidden = release.downloadable;
    $('now').textContent = state === 'ready' ? '继续安装' : state === 'failed' ? '重新下载' : '立即更新';
    $('later').textContent = state === 'downloading' ? '取消下载' : '稍后再说';
    $('later').disabled = state === 'installing';
  }

  function offer() {
    clearTimeout(timer);
    if (!deferred || !release?.version) return;
    if (!deferred.manual && !$('remind').checked) { deferred = null; return; }
    if (document.hidden || isBusy() || document.querySelector('dialog[open]:not(#about-dialog)') ||
        (!deferred.manual && document.getElementById('about-dialog').open)) {
      timer = setTimeout(offer, 1500);
      return;
    }
    deferred = null;
    $('ignore').checked = !$('remind').checked;
    $('versions').textContent = release.current + '  →  ' + release.version;
    display('offer', '发现新版本', release.downloadable
      ? '是否更新闪控？确认后将通过镜像下载安装包，校验完成后会打开系统安装器。'
      : '此版本缺少可用的安装包校验信息，请前往 GitHub 发布页查看。');
    dialog.showModal();
  }

  async function check(manual) {
    if (dialog.open) return;
    if (manual && isBusy()) { status('请在远控结束后检查更新。'); return; }
    if (!manual && (checking || release)) return;
    if (manual) status('正在检查更新…');
    deferred = { manual };
    // A manual tap during startup joins the same native request.
    if (checking) return;
    try {
      checking = native.checkUpdate();
      release = await checking;
      const requested = deferred.manual;
      if (requested) status(release?.version ? '' : '已是最新版本');
      if (release?.version) offer();
      else deferred = null;
    } catch (error) {
      if (deferred?.manual) status(error.message);
      deferred = null;
    } finally { checking = null; }
  }

  const mb = bytes => (bytes / 1048576).toFixed(2) + ' MB';
  let started, lastSource;
  window.addEventListener('flash-update-progress', ({ detail: { source, bytes, total } }) => {
    if (state !== 'downloading') return;
    if (lastSource !== source || !bytes) { started = performance.now(); lastSource = source; }
    const rate = bytes * 1000 / Math.max(100, performance.now() - started);
    const progress = $('progress');
    if (total > 0) { progress.max = total; progress.value = bytes; }
    else progress.removeAttribute('value');
    $('message').textContent = bytes === total && total > 0 ? '正在校验安装包…'
      : source + (bytes ? ' · ' + mb(rate) + '/s' : ' · 正在连接…');
    $('bytes').textContent = mb(bytes) + (total > 0 ? ' / ' + mb(total) + ' · ' + Math.floor(bytes / total * 100) + '%' : '');
  });

  async function install() {
    if (isBusy() || document.hidden) {
      display('ready', '安装包已就绪', '请结束远控并返回闪控，再继续安装。');
      return;
    }
    display('installing', '等待系统确认', '请在系统中允许安装此应用，然后确认更新。');
    try {
      await native.installUpdate();
      dialog.close();
    } catch (error) {
      display('ready', '安装包已就绪', error.message);
    }
  }

  $('now').onclick = async () => {
    if (state === 'ready') return install();
    if (state !== 'offer' && state !== 'failed') return;
    if (isBusy()) { $('message').textContent = '请先结束远控，再开始更新。'; return; }
    const id = ++attempt;
    $('progress').removeAttribute('value');
    $('bytes').textContent = '';
    display('downloading', '正在下载更新', '正在连接镜像…');
    try {
      await native.downloadUpdate(release.version);
      if (id === attempt && dialog.open) await install();
    } catch (error) {
      if (id === attempt && dialog.open) display('failed', '未能完成更新', error.message);
    }
  };

  function dismiss() {
    if (state === 'installing') return;
    ++attempt;
    if (state === 'downloading') void native.cancelUpdate().catch(() => {});
    state = '';
    dialog.close();
  }
  dialog.addEventListener('cancel', event => { event.preventDefault(); dismiss(); });
  $('later').onclick = dismiss;
  $('check').onclick = () => void check(true);
  setTimeout(() => void check(false), 1200);
} });
