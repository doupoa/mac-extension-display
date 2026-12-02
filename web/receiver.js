const $ = (id) => document.getElementById(id);
const screenView = $('screen');
const frame = $('frame');
const digitGroup = $('digits');
const digits = [...digitGroup.elements];
const codeHint = $('code-hint');
const idleHint = codeHint.textContent;
let joining = false;
let current;
let displayed = false;
let controlsTimer;
let scaleMode = 'auto';

async function post(path, payload, timeout) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeout);
  try {
    const response = await fetch('/api/' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), signal: abort.signal,
    });
    return { ok: response.ok, data: await response.json() };
  } finally {
    clearTimeout(timer);
  }
}

function error(message) {
  $('error').textContent = message;
  $('error').hidden = !message;
}

function fullscreen() {
  if (document.fullscreenEnabled && !document.fullscreenElement) {
    return screenView.requestFullscreen().catch(() => {});
  }
}

function controls() {
  $('controls').classList.remove('quiet');
  clearTimeout(controlsTimer);
  if (document.fullscreenElement && displayed) {
    controlsTimer = setTimeout(() => $('controls').classList.add('quiet'), 2200);
  }
}

function layout() {
  if (!current) return;
  const displayRatio = window.devicePixelRatio || 1;
  const width = current.width / displayRatio;
  const height = current.height / displayRatio;
  const available = Math.min(innerWidth / width, innerHeight / height);
  const shouldFit = scaleMode === 'fit' || (scaleMode === 'auto' && available < .999);
  const scale = shouldFit ? available : 1;
  frame.style.width = `${width * scale}px`;
  frame.style.height = `${height * scale}px`;
  frame.style.left = `${Math.round((innerWidth - width * scale) * displayRatio / 2) / displayRatio}px`;
  frame.style.top = `${Math.round((innerHeight - height * scale) * displayRatio / 2) / displayRatio}px`;
  $('scale').textContent = shouldFit ? '原尺寸' : '适应窗口';
  $('size').textContent = `${current.width} × ${current.height}`;
  $('full').hidden = !document.fullscreenEnabled;
  $('full').textContent = document.fullscreenElement ? '退出全屏' : '进入全屏';
}

function show(size, enterFull) {
  const stream = { ...size, abort: new AbortController() };
  current = stream;
  frame.width = size.width;
  frame.height = size.height;
  stream.canvas = frame.getContext('2d', { alpha: false, colorSpace: 'srgb' });
  scaleMode = 'auto';
  $('pairing').hidden = true;
  screenView.hidden = false;
  $('waiting').hidden = false;
  $('waiting').textContent = '正在创建 Mac 扩展屏…';
  layout();
  if (enterFull) fullscreen();
  poll(stream);
}

function reset(message) {
  current?.abort.abort();
  current = undefined;
  displayed = false;
  frame.width = 1;
  frame.height = 1;
  frame.hidden = true;
  if (document.fullscreenElement === screenView) document.exitFullscreen().catch(() => {});
  screenView.hidden = true;
  $('pairing').hidden = false;
  clearDigits();
  error(message);
}

async function drawFrame(blob, stream, [x, y, width, height]) {
  const decodeBitmap = window.createImageBitmap;
  const url = decodeBitmap ? null : URL.createObjectURL(blob);
  let image;
  try {
    if (decodeBitmap) {
      image = await decodeBitmap(blob);
    } else {
      image = new Image();
      image.src = url;
      await image.decode();
    }
    if (current !== stream) return;
    if ((image.naturalWidth ?? image.width) !== width || (image.naturalHeight ?? image.height) !== height ||
        (!displayed && (width !== stream.width || height !== stream.height))) throw new Error();
    stream.canvas.drawImage(image, x, y);
  } finally {
    image?.close?.();
    if (url) URL.revokeObjectURL(url);
  }
}

async function poll(stream) {
  let after = '0';
  let lost = false;
  while (current === stream) {
    try {
      const response = await fetch('/api/frame?after=' + after, { signal: stream.abort.signal });
      if (current !== stream) return;
      if (response.status === 401 || response.status === 410) {
        const { message } = await response.json();
        if (current === stream) reset(message);
        return;
      }
      if (!response.ok) throw new Error();
      if (response.status === 204) {
        if (lost && displayed) $('waiting').hidden = true;
        if (!displayed) $('waiting').textContent = '正在创建 Mac 扩展屏…';
        lost = false;
        continue;
      }
      const rect = response.headers.get('X-Frame-Rect')?.split(',').map(Number);
      if (!rect || rect.length !== 4) throw new Error();
      const first = !displayed;
      await drawFrame(await response.blob(), stream, rect);
      if (current !== stream) return;
      displayed = true;
      frame.hidden = false;
      $('waiting').hidden = true;
      if (first || lost) controls();
      lost = false;
      after = response.headers.get('X-Frame-Number');
    } catch {
      if (current !== stream) return;
      $('waiting').textContent = '正在重新连接 Mac…';
      $('waiting').hidden = false;
      lost = true;
      await new Promise((resolve) => setTimeout(resolve, 950));
    }
  }
}

function clearDigits() {
  for (const digit of digits) digit.value = '';
  digits[0].focus();
}

function readDigits(text) {
  return text.replace(/[０-９]/g, (digit) => String(digit.charCodeAt(0) - 0xFF10)).replace(/[^0-9]/g, '');
}

function enterDigits(index, entered) {
  if (!entered || joining) return;
  error('');
  if (entered.length === digits.length) index = 0;
  for (const number of entered) {
    if (index === digits.length) break;
    digits[index++].value = number;
  }
  const next = digits.findIndex((digit, position) => position >= index && !digit.value);
  digits[next === -1 ? Math.min(index, digits.length - 1) : next].focus();
  if (digits.every((digit) => digit.value)) $('connect').requestSubmit();
}

digits.forEach((digit, index) => {
  digit.addEventListener('focus', () => digit.select());
  digit.addEventListener('input', (event) => {
    if (event.isComposing) return;
    const value = readDigits(digit.value);
    digit.value = '';
    if (value) enterDigits(index, value);
    else error('');
  });
  digit.addEventListener('compositionend', () => {
    const value = readDigits(digit.value);
    digit.value = '';
    enterDigits(index, value);
  });
  digit.addEventListener('paste', (event) => {
    event.preventDefault();
    const value = readDigits(event.clipboardData.getData('text'));
    if (value.length <= digits.length) enterDigits(index, value);
  });
  digit.addEventListener('keydown', (event) => {
    const last = digits.length - 1;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      digits[Math.max(index - 1, 0)].focus();
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      digits[Math.min(index + 1, last)].focus();
    } else if (event.key === 'Backspace' && !digit.value && index > 0) {
      event.preventDefault();
      digits[index - 1].value = '';
      digits[index - 1].focus();
      error('');
    }
  });
});

$('connect').addEventListener('submit', async (event) => {
  event.preventDefault();
  const code = digits.map((digit) => digit.value).join('');
  if (joining || current || !/^\d{8}$/.test(code)) return;
  joining = true;
  digitGroup.disabled = true;
  $('connect').setAttribute('aria-busy', 'true');
  codeHint.textContent = '正在连接 Mac…';
  error('');
  try {
    const dpr = window.devicePixelRatio || 1;
    const { ok, data } = await post('join', {
      code,
      width: Math.round(window.screen.width * dpr),
      height: Math.round(window.screen.height * dpr),
    }, 4500);
    if (ok) show(data, true);
    else error(data.message);
  } catch { error('暂时无法连接 Mac，请确认接收地址仍有效。'); }
  finally {
    joining = false;
    digitGroup.disabled = false;
    $('connect').removeAttribute('aria-busy');
    codeHint.textContent = idleHint;
    if (!current) clearDigits();
  }
});

$('full').addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else fullscreen();
});
$('scale').addEventListener('click', () => {
  scaleMode = $('scale').textContent === '原尺寸' ? 'pixels' : 'fit';
  layout();
});
$('leave').addEventListener('click', async () => {
  $('leave').disabled = true;
  try {
    await post('leave', {}, 2500);
    reset('');
  } catch { reset('已断开。Mac 将在约 25 秒后结束共享。'); }
  finally { $('leave').disabled = false; }
});
screenView.addEventListener('pointermove', controls);
screenView.addEventListener('pointerdown', controls);
document.addEventListener('fullscreenchange', () => { controls(); layout(); });
window.addEventListener('resize', layout);

fetch('/api/screen').then(async (response) => {
  if (response.status !== 200) return;
  const size = await response.json();
  if (!current && !joining) show(size, false);
}).catch(() => {});
