(() => {
  const storageKey = 'flash.android.keyMapping';
  const codes = new Map([
    ...Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', label => ['Key' + label, label]),
    ...Array.from('1234567890', label => ['Digit' + label, label]),
    ['Space', '空格'], ['Enter', '回车'], ['Escape', 'Esc'], ['Tab', 'Tab'], ['Backspace', '退格'],
    ['ArrowUp', '↑'], ['ArrowLeft', '←'], ['ArrowDown', '↓'], ['ArrowRight', '→'],
    ['ControlLeft', 'Ctrl'], ['ShiftLeft', 'Shift'], ['AltLeft', 'Alt'],
    ...Array.from({ length: 12 }, (_, i) => ['F' + (i + 1), 'F' + (i + 1)]),
  ]);
  const defaults = [
    { code: 'KeyW', x: 15, y: 64 }, { code: 'KeyA', x: 8, y: 81 },
    { code: 'KeyS', x: 15, y: 81 }, { code: 'KeyD', x: 22, y: 81 },
    { code: 'Space', x: 78, y: 78 },
  ];
  const limit = 16;
  const constrain = (value, lower, upper) => Math.min(upper, Math.max(lower, value));

  function loadMappings() {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey));
      if (Array.isArray(saved) && saved.length <= limit) {
        return saved.filter(item => codes.has(item?.code) && Number.isFinite(item.x) && Number.isFinite(item.y))
          .filter((item, index, list) => list.findIndex(candidate => candidate.code === item.code) === index)
          .map(({ code, x, y }) => ({ code, x: constrain(x, 5, 95), y: constrain(y, 15, 93) }));
      }
    } catch { /* Use the default map when storage is unavailable. */ }
    return defaults.map(item => ({ ...item }));
  }

  function setup({ remote, sendInput }) {
    const overlay = document.createElement('section');
    overlay.className = 'android-key-mapping';
    overlay.setAttribute('aria-label', '触屏按键映射');
    overlay.hidden = true;
    overlay.innerHTML = `
      <div class="android-mapped-buttons"></div>
      <div class="android-mapping-editor" hidden>
        <label>映射按键 <select class="android-mapping-code" aria-label="映射按键"></select></label>
        <button type="button" data-map-action="add">添加</button>
        <button type="button" data-map-action="remove">移除</button>
        <button type="button" data-map-action="reset">恢复默认</button>
        <button type="button" data-map-action="done">完成</button>
        <p>拖动按键调整位置。</p>
      </div>`;
    remote.append(overlay);
    const buttons = overlay.querySelector('.android-mapped-buttons');
    const editor = overlay.querySelector('.android-mapping-editor');
    const select = overlay.querySelector('select');
    const remove = overlay.querySelector('[data-map-action=remove]');
    const add = overlay.querySelector('[data-map-action=add]');
    let mappings = loadMappings();
    let editing = false;
    let active = false;
    let selected = 0;
    const held = new Map();

    function save() {
      try { localStorage.setItem(storageKey, JSON.stringify(mappings)); } catch { /* Use the current layout in this run. */ }
    }

    function release() {
      const pressed = [...held];
      held.clear();
      for (const [code, { button, pointerId }] of pressed) {
        sendInput('keyUp', { code });
        if (button.hasPointerCapture(pointerId)) button.releasePointerCapture(pointerId);
      }
    }

    function drawPosition(button, mapping) {
      button.style.left = mapping.x + '%';
      button.style.top = mapping.y + '%';
    }

    function drawSelection() {
      const current = mappings[selected];
      for (const [index, button] of Array.from(buttons.children).entries()) {
        button.classList.toggle('selected', index === selected);
      }
      select.replaceChildren();
      for (const [code, label] of codes) {
        if (code !== current?.code && mappings.some(item => item.code === code)) continue;
        select.append(new Option(label, code, false, code === current?.code));
      }
      select.disabled = remove.disabled = !current;
      add.disabled = mappings.length >= limit;
    }

    function render() {
      buttons.replaceChildren(...mappings.map((mapping, index) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = codes.get(mapping.code);
        button.setAttribute('aria-label', `映射 ${button.textContent}`);
        drawPosition(button, mapping);
        button.addEventListener('pointerdown', event => {
          if (!active || event.button !== 0 || held.has(mapping.code)) return;
          event.preventDefault();
          button.setPointerCapture(event.pointerId);
          if (editing) {
            selected = index;
            drawSelection();
          } else {
            held.set(mapping.code, { button, pointerId: event.pointerId });
            sendInput('keyDown', { code: mapping.code });
          }
        });
        button.addEventListener('pointermove', event => {
          if (!editing || !button.hasPointerCapture(event.pointerId)) return;
          const { left, top, width, height } = overlay.getBoundingClientRect();
          if (!width || !height) return;
          mapping.x = constrain((event.clientX - left) / width * 100, 5, 95);
          mapping.y = constrain((event.clientY - top) / height * 100, 15, 93);
          drawPosition(button, mapping);
        });
        button.addEventListener('lostpointercapture', event => {
          if (editing) save();
          else if (held.get(mapping.code)?.pointerId === event.pointerId) {
            held.delete(mapping.code);
            sendInput('keyUp', { code: mapping.code });
          }
        });
        button.addEventListener('click', event => {
          if (event.detail) return;
          if (editing) {
            selected = index;
            drawSelection();
          } else if (active) {
            sendInput('keyDown', { code: mapping.code });
            sendInput('keyUp', { code: mapping.code });
          }
        });
        return button;
      }));
      drawSelection();
    }

    function setEditing(value) {
      release();
      editing = active && value;
      overlay.classList.toggle('editing', editing);
      editor.hidden = !editing;
      if (editing) drawSelection();
    }

    select.addEventListener('change', () => {
      if (!mappings[selected] || !codes.has(select.value)) return;
      mappings[selected].code = select.value;
      save();
      render();
    });
    editor.addEventListener('click', event => {
      switch (event.target.dataset.mapAction) {
        case 'add': {
          const code = Array.from(codes.keys()).find(key => !mappings.some(item => item.code === key));
          if (!code || mappings.length >= limit) return;
          selected = mappings.push({ code, x: 38 + (mappings.length % 5) * 7, y: 65 }) - 1;
          break;
        }
        case 'remove':
          if (!mappings[selected]) return;
          mappings.splice(selected, 1);
          selected = Math.max(0, Math.min(selected, mappings.length - 1));
          break;
        case 'reset':
          mappings = defaults.map(item => ({ ...item }));
          selected = 0;
          break;
        case 'done':
          setEditing(false);
          return;
        default:
          return;
      }
      save();
      render();
    });
    render();
    return {
      edit: () => setEditing(true),
      closeEditor() {
        if (!editing) return false;
        setEditing(false);
        return true;
      },
      release,
      setEnabled(enabled) {
        if (active && !enabled) setEditing(false);
        active = enabled;
        overlay.hidden = !enabled;
      },
    };
  }
  globalThis.FlashAndroidKeyMapping = Object.freeze({ setup });
})();
