(() => {
  const input = document.getElementById('join-code');
  const container = input.closest('.assist-code');
  const size = 8;
  const legacyCode = /^[A-Fa-f0-9]{12}-[\w-]{22}$/;
  const cells = Array.from({ length: size }, () => document.createElement('span'));
  container.querySelector('.assist-code-cells').append(...cells);

  function shortCode(value) {
    return value.replace(/[０-９Ａ-Ｚａ-ｚ]/g, character => character.normalize('NFKC'))
      .replace(/[^a-z0-9]/gi, '')
      .slice(0, size)
      .toUpperCase();
  }

  function render() {
    const legacy = legacyCode.test(input.value.trim());
    const code = legacy ? '' : shortCode(input.value);
    container.dataset.legacy = String(legacy);
    const active = Math.min(shortCode(input.value.slice(0, input.selectionStart ?? 0)).length, size - 1);
    cells.forEach((cell, index) => {
      cell.textContent = code[index] ?? '';
      cell.toggleAttribute('data-current', index === active);
    });
  }

  function commit() {
    const raw = input.value;
    if (legacyCode.test(raw.trim())) input.value = raw.trim();
    else {
      const caret = shortCode(raw.slice(0, input.selectionStart ?? raw.length)).length;
      const code = shortCode(raw);
      if (raw !== code) {
        input.value = code;
        input.setSelectionRange(caret, caret);
      }
    }
    render();
  }

  input.addEventListener('input', event => {
    if (event.isComposing) render();
    else commit();
  });
  input.addEventListener('compositionend', commit);
  for (const event of ['focus', 'keyup', 'select']) input.addEventListener(event, render);
  input.addEventListener('click', event => {
    if (event.detail === 1 && input.selectionStart === input.selectionEnd && !legacyCode.test(input.value)) {
      const passed = cells.findIndex(cell => event.clientX < cell.getBoundingClientRect().right);
      const caret = Math.min(input.value.length, passed < 0 ? size : passed);
      input.setSelectionRange(caret, caret);
    }
    render();
  });
  render();
})();
