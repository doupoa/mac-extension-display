const $ = (id) => document.getElementById(id);
let expiration;
let ended = false;

function render(state) {
  const idle = state.phase === 'idle';
  $('pairing').hidden = !idle;
  $('session').hidden = idle;
  $('stop').disabled = state.phase === 'stopping';
  $('connection').textContent = {
    idle: '等待 Windows 连接', starting: '正在创建扩展屏', live: '正在共享扩展屏', stopping: '正在结束共享',
  }[state.phase];
  $('url').value = state.url;
  $('code').textContent = state.code?.replace(/^(....)/, '$1 ') || '';
  $('fingerprint').textContent = state.fingerprint;
  $('permission').hidden = state.permission !== false;
  $('session-text').textContent = state.size ? `分辨率 ${state.size} · 在 Mac 上把窗口拖到扩展屏即可。` : '';
  $('error').hidden = !state.lastError;
  $('error').textContent = state.lastError;
  expiration = state.expires;
  countdown();
}

function countdown() {
  if (!expiration) return;
  const seconds = Math.max(0, Math.ceil((expiration - Date.now()) / 1000));
  $('expires').textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')} 后更新`;
}

async function refresh() {
  if (ended) return;
  try {
    const response = await fetch('/api/status');
    if (!response.ok) throw new Error();
    render(await response.json());
  } catch {
    $('connection').textContent = 'Mac 应用未运行';
    $('pairing').hidden = true;
    $('session').hidden = true;
  }
}

async function action(path) {
  const response = await fetch('/api/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  if (response.ok) render(await response.json());
}

$('copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('url').value); }
  catch { $('url').select(); return; }
  $('copy').textContent = '已复制';
  setTimeout(() => $('copy').textContent = '复制', 1300);
});
$('renew').addEventListener('click', () => action('renew'));
$('stop').addEventListener('click', () => action('stop'));
$('grant').addEventListener('click', () => action('permission'));
$('settings').addEventListener('click', () => action('settings'));
$('quit').addEventListener('click', async () => {
  await action('quit');
  ended = true;
  for (const id of ['pairing', 'session', 'permission', 'quit', 'error']) $(id).hidden = true;
  $('connection').textContent = '应用已退出';
});
setInterval(countdown, 500);
setInterval(refresh, 1500);
refresh();
