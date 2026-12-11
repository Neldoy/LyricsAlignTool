// LyricsAlignTool 前端冒烟回归（无第三方依赖，Node 22+）。
//
// 用法:
//   node scripts/frontend_smoke.mjs [--repo <path>] [--chrome <path>] [--keep] [--verbose]
//
// 做什么:
//   用 ffmpeg 生成 20s / 640x360 / 4 条音轨的测试视频（缓存在系统临时目录），
//   起一个空数据目录的临时后端和无头 Chrome，通过 CDP 走完整流程：
//   启动页导入 -> 进入工程 -> 三向联动 -> 文本编辑/保存/导出 QRC -> 复制块被拦/修对/重载
//   -> 「字幕→语音」胶囊（显示/写入/Ctrl+Z/窄屏/空行自愈） -> 快捷键 -> 切轨
//   -> 返回首页/重进 -> 刷新 #/p/<id> -> 播放/暂停 -> 上下比例分隔条，共 162 项断言。
//
// 选项:
//   --repo <path>   仓库根目录（默认：本脚本所在目录的上一级）
//   --chrome <path> Chrome/Edge 可执行文件（默认：CHROME_PATH 或常见安装路径）
//   --keep          保留临时 data / Chrome profile 目录（默认清理）
//   --verbose       输出临时后端的 stderr
//
// 依赖: Node 22+（全局 fetch / WebSocket）、仓库内 workenv 的 Python、Chrome/Edge、ffmpeg。
// 素材只写系统临时目录，不写入仓库。退出码 0 全过，1 有失败。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

const FIXTURE_REL = path.join('app', 'tests', 'fixtures', 'ocr', 'MuGuiYingGuaShuaiLiuWenHuiBanDi1Ji_seg01_zbjm_ocr.txt');
const PROJECT_NAME = 'smoke项目';
const ASSET_DIR = path.join(os.tmpdir(), 'lyrics_smoke_assets');
const CLIP_PATH = path.join(ASSET_DIR, 'clip.mp4');

// ---------------------------------------------------------------- 参数与定位

function parseArgs(argv) {
  const out = { keep: false, verbose: false, repo: '', chrome: '' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--keep') out.keep = true;
    else if (arg === '--verbose') out.verbose = true;
    else if (arg === '--repo' && argv[i + 1]) out.repo = argv[++i];
    else if (arg === '--chrome' && argv[i + 1]) out.chrome = argv[++i];
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`未知参数: ${arg}`);
  }
  return out;
}

// 不额外引入 node:url，手工把 import.meta.url 转成本地路径（兼容 Windows 盘符）。
function scriptDir() {
  let p = decodeURIComponent(new URL(import.meta.url).pathname);
  if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
  return path.dirname(p);
}

function findPython(repo) {
  const candidates = process.platform === 'win32'
    ? [path.join(repo, 'workenv', 'python.exe')]
    : [path.join(repo, 'workenv', 'bin', 'python')];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    `找不到 ${candidates[0]}。请先执行 scripts/setup_env.ps1 还原 workenv，或确认 --repo 指向仓库根目录。`,
  );
}

function findChrome(explicit) {
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new Error(`--chrome 指定的文件不存在: ${explicit}`);
    return explicit;
  }
  if (process.env.CHROME_PATH) {
    if (!fs.existsSync(process.env.CHROME_PATH)) {
      throw new Error(`CHROME_PATH 指向的文件不存在: ${process.env.CHROME_PATH}`);
    }
    return process.env.CHROME_PATH;
  }
  const names = process.platform === 'win32'
    ? [
      ['Google', 'Chrome', 'Application', 'chrome.exe'],
      ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
    ]
    : [];
  const roots = [
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA,
  ].filter(Boolean);
  const candidates = [];
  for (const root of roots) {
    for (const parts of names) candidates.push(path.join(root, ...parts));
  }
  if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  } else if (process.platform !== 'win32') {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('找不到 Chrome/Edge。请用 --chrome <path> 或环境变量 CHROME_PATH 指定可执行文件。');
}

function findFfmpeg(repo) {
  const name = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const bundled = path.join(repo, 'ffmpeg', name);
  if (fs.existsSync(bundled)) return bundled;
  const probe = spawnSync(name, ['-version'], { stdio: 'ignore', windowsHide: true });
  if (probe.status === 0) return name;
  throw new Error(`找不到 ffmpeg：${bundled} 不存在，PATH 中也没有可用的 ffmpeg。`);
}

// ---------------------------------------------------------------- 测试素材

/* 校验缓存素材确实是冒烟需要的形状：1 条视频 + 4 条音轨、时长约 20s。
 * ffprobe 不一定随 ffmpeg 一起分发（仓库 ffmpeg/ 只有 ffmpeg.exe），
 * 因此用 `ffmpeg -i` 的 stderr 解析流信息。 */
function clipIsValid(ffmpeg, file = CLIP_PATH) {
  if (!fs.existsSync(file) || fs.statSync(file).size <= 1024) return false;
  /* 只探测输入，不产出文件；ffmpeg 对“无输出”会返回非 0，故不看 status */
  const probe = spawnSync(ffmpeg, ['-hide_banner', '-i', file], {
    stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, timeout: 30000,
  });
  const text = String(probe.stderr || '');
  const videos = (text.match(/Stream #\d+:\d+.*?: Video:/g) || []).length;
  const audios = (text.match(/Stream #\d+:\d+.*?: Audio:/g) || []).length;
  const dm = text.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!dm) return false;
  const duration = Number(dm[1]) * 3600 + Number(dm[2]) * 60 + parseFloat(dm[3]);
  return videos === 1 && audios === 4 && Math.abs(duration - 20) <= 1;
}

function ensureClip(ffmpeg) {
  if (clipIsValid(ffmpeg)) {
    console.log(`测试视频（复用）: ${CLIP_PATH}`);
    return;
  }
  fs.mkdirSync(ASSET_DIR, { recursive: true });
  /* 先写本进程独占的临时文件再原子改名：并发跑冒烟时谁都不会读到半截文件 */
  const tmpPath = `${CLIP_PATH}.${process.pid}.tmp.mp4`;
  console.log(`生成测试视频: ${tmpPath}`);
  const args = [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=25:d=20',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20',
    '-f', 'lavfi', '-i', 'sine=frequency=554:duration=20',
    '-f', 'lavfi', '-i', 'sine=frequency=659:duration=20',
    '-f', 'lavfi', '-i', 'sine=frequency=880:duration=20',
    '-map', '0:v:0',
    '-map', '1:a:0', '-map', '2:a:0', '-map', '3:a:0', '-map', '4:a:0',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '64k',
    '-shortest', '-t', '20',
    tmpPath,
  ];
  const res = spawnSync(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, timeout: 180000 });
  if (res.error) {
    try { fs.rmSync(tmpPath, { force: true }); } catch (e) { /* ignore */ }
    throw new Error(`ffmpeg 启动失败: ${res.error.message}`);
  }
  if (res.status !== 0) {
    try { fs.rmSync(tmpPath, { force: true }); } catch (e) { /* ignore */ }
    throw new Error(`ffmpeg 生成测试视频失败（退出码 ${res.status}）: ${String(res.stderr || '').slice(-800)}`);
  }
  if (!clipIsValid(ffmpeg, tmpPath)) {
    try { fs.rmSync(tmpPath, { force: true }); } catch (e) { /* ignore */ }
    throw new Error(`ffmpeg 未生成有效的测试视频: ${tmpPath}`);
  }
  try {
    fs.renameSync(tmpPath, CLIP_PATH);
  } catch (e) {
    /* 另一并发进程可能已先写入目标：丢弃自己的临时文件，复用对方结果 */
    try { fs.rmSync(tmpPath, { force: true }); } catch (err) { /* ignore */ }
    if (!clipIsValid(ffmpeg)) throw new Error(`缓存素材写入冲突且现有文件不可用: ${e.message}`);
  }
  if (!clipIsValid(ffmpeg)) throw new Error(`缓存素材校验失败: ${CLIP_PATH}`);
}

// ---------------------------------------------------------------- CDP 客户端

let ws = null;
let msgId = 0;
const pending = new Map();
const listeners = new Map();

function send(method, params = {}) {
  const id = ++msgId;
  return new Promise((resolve, reject) => {
    if (!ws) { reject(new Error('CDP 未连接')); return; }
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

function on(event, cb) {
  if (!listeners.has(event)) listeners.set(event, []);
  listeners.get(event).push(cb);
}

async function connect(cdp) {
  const info = await (await fetch(`${cdp}/json/new?about:blank`, { method: 'PUT' })).json();
  const WebSocketImpl = globalThis.WebSocket;
  if (!WebSocketImpl) throw new Error('当前 Node 没有全局 WebSocket，需要 Node 22+');
  ws = new WebSocketImpl(info.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
      return;
    }
    for (const cb of listeners.get(msg.method) || []) cb(msg.params);
  });
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
}

async function evaluate(expression) {
  const r = await send('Runtime.evaluate', {
    expression, awaitPromise: true, returnByValue: true, userGesture: true,
  });
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error(`页面脚本异常: ${d.text || ''} ${(d.exception && d.exception.description) || ''}`.trim());
  }
  return r.result ? r.result.value : undefined;
}

async function waitFor(expr, timeout = 20000, label = expr) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    try {
      if (await evaluate(`!!(${expr})`)) return true;
    } catch (e) { /* 页面尚未就绪，重试 */ }
    await sleep(120);
  }
  throw new Error(`等待超时: ${label}`);
}

function setInput(selector, value) {
  return evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return el.value;
  })()`);
}

function click(selector) {
  return evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.click();
    return true;
  })()`);
}

/* 真实鼠标拖拽（Input.dispatchMouseEvent 才有 user activation，程序化事件不算）。
 * x/y 相对元素内容区，dx 为水平位移；用于验证锁定期波形边界拖不动。 */
async function drag(selector, x, y, dx) {
  const box = await evaluate(`(() => {
    const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  })()`);
  const px = box.left + Math.max(0, Math.min(x, box.width - 1));
  const py = box.top + Math.max(0, Math.min(y, box.height - 1));
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: px, y: py, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px + dx, y: py, button: 'left', buttons: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: px + dx, y: py, button: 'left', clickCount: 1 });
  await sleep(120);
}

// ---------------------------------------------------------------- 进程管理

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function randomPort(min, max) {
  return crypto.randomInt(min, max + 1);
}

function isAlive(proc) {
  return proc && proc.exitCode === null && proc.signalCode === null;
}

async function waitHttp(url, proc, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (proc && !isAlive(proc)) {
      throw new Error(`子进程已退出（退出码 ${proc.exitCode}）`);
    }
    try {
      const r = await fetch(url);
      if (r.ok || r.status < 500) return r;
    } catch (e) { /* 尚未监听，重试 */ }
    await sleep(150);
  }
  throw new Error(`等待超时: ${url}`);
}

function killTree(proc) {
  if (!proc || !proc.pid) return;
  if (process.platform === 'win32') {
    // python / Chrome 都可能带子进程；只对自己刚启动的 pid 做树杀。
    // 已退出的 pid 不再 taskkill，避免 pid 被复用后误杀无关进程。
    if (proc.exitCode === null) {
      try { proc.kill(); } catch (e) { /* ignore */ }
      spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    }
  } else {
    try { proc.kill('SIGKILL'); } catch (e) { /* ignore */ }
  }
}

// ---------------------------------------------------------------- 冒烟主流程

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('用法: node scripts/frontend_smoke.mjs [--repo <path>] [--chrome <path>] [--keep] [--verbose]');
    return;
  }

  const defaultRepo = path.resolve(scriptDir(), '..');
  const repo = path.resolve(args.repo || defaultRepo);
  const serverEntry = path.join(repo, 'app', 'server.py');
  if (!fs.existsSync(serverEntry)) throw new Error(`不是仓库根目录（缺少 app/server.py）: ${repo}`);
  const fixture = path.join(repo, FIXTURE_REL);
  if (!fs.existsSync(fixture)) throw new Error(`测试歌词不存在: ${fixture}`);

  const python = findPython(repo);
  const chrome = findChrome(args.chrome);
  const ffmpeg = findFfmpeg(repo);
  ensureClip(ffmpeg);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics_smoke_data_'));
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics_smoke_profile_'));
  let serverProc = null;
  let chromeProc = null;
  let backendPort = 0;
  let cdpPort = 0;
  let base = '';
  let cdp = '';
  const pageErrors = [];
  const checks = [];

  function check(name, cond, detail = '') {
    checks.push({ name, ok: !!cond, detail });
    console.log(`  [${cond ? 'PASS' : 'FAIL'}] ${name}${cond ? '' : '  ' + detail}`);
  }

  function fail(msg) { throw new Error(msg); }

  /* 音频对齐探针：等元数据就绪并落定后，断言 currentTime 与 S.playhead 相差 <= 250ms
   * （回归：工程首次载入时歌词先到、音频后到，旧实现只动 UI，音频停在 0）。 */
  async function checkAudioAligned(label, srcPart = '') {
    if (srcPart) {
      await waitFor(`(document.getElementById('player').getAttribute('src') || '').includes(${JSON.stringify(srcPart)})`,
        10000, `${label} 的音频 src`);
    }
    await waitFor(`document.getElementById('player').readyState >= 1`, 15000, `${label} 的音频元数据`);
    await sleep(400);
    const a = await evaluate(`(() => {
      const p = document.getElementById('player');
      return {
        ctMs: Math.round(p.currentTime * 1000),
        playhead: __preEditorState().playhead,
        timeCur: document.getElementById('timeCur').textContent
      };
    })()`);
    check(label, Math.abs(a.ctMs - a.playhead) <= 250, JSON.stringify(a));
    return a;
  }

  function startServer(port) {
    const code = [
      'import os,sys',
      'sys.path.insert(0, os.path.join(os.environ["SMOKE_REPO"], "app"))',
      'from server import create_app',
      'create_app(os.environ["SMOKE_DATA"]).run(host="127.0.0.1", port=int(os.environ["SMOKE_PORT"]), debug=False, threaded=True)',
    ].join('\n');
    const proc = spawn(python, ['-c', code], {
      cwd: repo,
      env: { ...process.env, SMOKE_REPO: repo, SMOKE_DATA: dataDir, SMOKE_PORT: String(port), PYTHONUTF8: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const log = [];
    proc.stdout.on('data', (d) => { log.push(String(d)); });
    proc.stderr.on('data', (d) => {
      log.push(String(d));
      if (args.verbose) process.stderr.write(d);
    });
    proc._smokeLog = () => log.join('').slice(-1500);
    return proc;
  }

  function startChrome(port) {
    const proc = spawn(chrome, [
      '--headless=new',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--mute-audio',
      '--autoplay-policy=no-user-gesture-required',
      '--window-size=1600,900',
      'about:blank',
    ], { stdio: 'ignore', windowsHide: true });
    return proc;
  }

  async function startBackend() {
    let lastError = null;
    for (let attempt = 1; attempt <= 5; attempt++) {
      backendPort = randomPort(5200, 5499);
      base = `http://127.0.0.1:${backendPort}`;
      serverProc = startServer(backendPort);
      try {
        await waitHttp(`${base}/api/ping`, serverProc, 15000);
        await sleep(200);
        if (!isAlive(serverProc)) throw new Error(`临时后端提前退出（端口 ${backendPort}）`);
        return;
      } catch (e) {
        lastError = e;
        killTree(serverProc);
        serverProc = null;
        if (attempt < 5) console.warn(`  临时后端启动失败，换端口重试（${attempt}/5）: ${e.message}`);
      }
    }
    throw new Error(`临时后端启动失败: ${lastError && lastError.message}`);
  }

  async function startChromeAndConnect() {
    let lastError = null;
    for (let attempt = 1; attempt <= 5; attempt++) {
      cdpPort = randomPort(9400, 9699);
      cdp = `http://127.0.0.1:${cdpPort}`;
      chromeProc = startChrome(cdpPort);
      try {
        await waitHttp(`${cdp}/json/version`, chromeProc, 15000);
        await sleep(200);
        if (!isAlive(chromeProc)) throw new Error(`Chrome 提前退出（端口 ${cdpPort}）`);
        await connect(cdp);
        on('Runtime.exceptionThrown', (p) => {
          const d = p.exceptionDetails || {};
          pageErrors.push(`exception: ${d.text || ''} ${(d.exception && d.exception.description) || ''}`.trim());
        });
        on('Log.entryAdded', (p) => {
          const e = p.entry || {};
          if (e.level === 'error') pageErrors.push(`log: ${e.text || ''}`);
        });
        on('Runtime.consoleAPICalled', (p) => {
          if (p.type !== 'error') return;
          pageErrors.push('console: ' + (p.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
        });
        return;
      } catch (e) {
        lastError = e;
        try { if (ws) ws.close(); } catch (err) { /* ignore */ }
        ws = null;
        killTree(chromeProc);
        chromeProc = null;
        if (attempt < 5) console.warn(`  Chrome 启动失败，换端口重试（${attempt}/5）: ${e.message}`);
      }
    }
    throw new Error(`Chrome 启动失败: ${lastError && lastError.message}`);
  }

  async function cleanup() {
    try { if (ws) ws.close(); } catch (e) { /* ignore */ }
    for (const p of [serverProc, chromeProc]) killTree(p);
    await sleep(400);
    if (args.keep) {
      console.log(`\n保留临时目录（--keep）:`);
      console.log(`  data:    ${dataDir}`);
      console.log(`  profile: ${profileDir}`);
    } else {
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
      try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    }
  }

  console.log(`仓库: ${repo}`);
  console.log(`Python: ${python}`);
  console.log(`Chrome: ${chrome}`);
  console.log(`ffmpeg: ${ffmpeg}`);
  console.log(`歌词: ${fixture}`);
  console.log(`临时数据: ${dataDir}`);
  console.log(`Chrome profile: ${profileDir}`);

  try {
    await startBackend();
    await startChromeAndConnect();
    console.log(`后端: ${base}  CDP: ${cdp}\n`);

    await send('Page.navigate', { url: base + '/' });
    await waitFor(`document.readyState === 'complete'`, 20000, '页面加载');
    await waitFor(`typeof window.__preEditorState === 'function'`, 20000, '脚本装载');

    // ---------- 启动页 ----------
    await waitFor(`document.getElementById('startMask') && !document.getElementById('startMask').classList.contains('hidden')`, 10000, '启动页可见');
    check('启动页可见', await evaluate(`!document.getElementById('startMask').classList.contains('hidden')`));
    /* 列表由启动时 loadProjects() 的响应异步渲染：先等它落定，否则这里是纯竞态 */
    await waitFor(`document.getElementById('startList').textContent.includes('暂无项目')`, 10000, '启动页空列表提示');
    check('空数据目录提示暂无项目', await evaluate(`document.getElementById('startList').textContent.includes('暂无项目')`),
      await evaluate(`document.getElementById('startList').textContent`));

    await setInput('#startVideo', CLIP_PATH);
    await sleep(100);
    check('视频路径自动带出歌词路径', await evaluate(`document.getElementById('startLyric').value.replace(/\\\\/g,'/').endsWith('clip_ocr.txt')`),
      await evaluate(`document.getElementById('startLyric').value`));
    await setInput('#startLyric', fixture);
    await setInput('#startName', PROJECT_NAME);
    await click('#btnStartUpload');

    try {
      await waitFor(`decodeURIComponent(location.hash) === '#/p/${PROJECT_NAME}' && __editState().lines > 0`, 30000, '导入并进入工程');
    } catch (e) {
      console.log('  [DEBUG] startStatus =', await evaluate(`document.getElementById('startStatus').textContent`));
      throw e;
    }
    check('导入后地址含工程 id', await evaluate(`decodeURIComponent(location.hash) === '#/p/${PROJECT_NAME}'`),
      await evaluate(`decodeURIComponent(location.hash)`));
    check('启动遮罩收起', await evaluate(`document.getElementById('startMask').classList.contains('hidden')`));
    check('顶栏项目名', await evaluate(`document.getElementById('topTitle').textContent === ${JSON.stringify(PROJECT_NAME)}`),
      await evaluate(`document.getElementById('topTitle').textContent`));

    await waitFor(`window.__waveState && window.__waveState() && window.__waveState().pxPerMs > 0`, 30000, '波形就绪');
    const st = await evaluate(`(() => ({
      lines: __editState().lines,
      value: __preEditorState().value,
      gutter: __gutterState(),
      wave: __waveState(),
      listRows: document.querySelectorAll('#lineList .line-item').length,
      trackOptions: Array.from(document.querySelectorAll('#trackSel option')).map(o => o.textContent),
      trackValue: document.getElementById('trackSel').value,
      editorState: __preEditorState().editorState,
      readOnly: __preEditorState().readOnly,
      activeZone: __preEditorState().activeZone
    }))()`);
    const blockCount = (st.value.match(/^\[语音\]/gm) || []).length;
    check('工程行数 > 0', st.lines > 0, String(st.lines));
    check('文本框语音行数 = 模型行数', blockCount === st.lines, `${blockCount} vs ${st.lines}`);
    check('文本以空行开头（块 1 也获得上方空行槽位）', st.value.startsWith('\n'),
      JSON.stringify(st.value.slice(0, 12)));
    check('每块上方恰好一个空行（无三连换行）', st.value.includes('\n\n\n') === false,
      JSON.stringify(st.value.slice(0, 40)));
    check('\\n\\n 分段数 = 语音行数（前置空行 + 块间空行）',
      st.value.split('\n\n').length === blockCount,
      `${st.value.split('\n\n').length} vs ${blockCount}`);
    check('行号槽号数 = 模型行数', st.gutter.numbers.length === st.lines, `${st.gutter.numbers.length} vs ${st.lines}`);
    check('块间分隔线数 = 行数-1', st.gutter.separators.length === Math.max(0, st.lines - 1),
      `${st.gutter.separators.length} vs ${st.lines - 1}`);
    check('默认高亮第 1 块', st.gutter.active === '1', String(st.gutter.active));
    check('左列表行数一致', st.listRows === st.lines, `${st.listRows} vs ${st.lines}`);
    check('波形跨度 > 0', st.wave.spanMs > 0, JSON.stringify(st.wave));
    check('音轨下拉有选项', st.trackOptions.length > 0, JSON.stringify(st.trackOptions));
    check('编辑器已可编辑', st.readOnly === false && st.editorState === '已保存', `${st.readOnly} / ${st.editorState}`);
    await checkAudioAligned('工程载入后音频对齐第一句');

    // ---------- 三向联动 ----------
    const nav = await evaluate(`(() => {
      const lines = __lyricsState();
      const ms = lines[2].start_ms;
      const a = __preNavFromTime(ms);
      const b = __barClickWord(1, 1);
      const c = __syncPreNav();
      document.querySelector('#lineList .line-item[data-i="3"]').click();
      return { a, b, c, afterList: __editState() };
    })()`);
    check('播放头跨行 -> 当前行/块同步', nav.a.curLine === 2 && nav.a.lastPreBlock === 3, JSON.stringify(nav.a));
    check('字块点击 -> 选行选字', nav.b.curLine === 1 && nav.b.curWord === 1, JSON.stringify(nav.b));
    check('编辑器同步不反向跳行', nav.c.lastPreBlock === 2, JSON.stringify(nav.c));
    check('左列表点击 -> 选行', nav.afterList.line === 3, JSON.stringify(nav.afterList));

    // ---------- 编辑 + 保存 ----------
    const editInfo = await evaluate(`(() => {
      const lines = __lyricsState();
      let idx = lines.findIndex(l => l.kind !== 'placeholder' && l.words && l.words.length);
      if (idx < 0) idx = 0;
      const ta = document.getElementById('draftEditor');
      const blocks = ta.value.split('\\n\\n');
      const block = blocks[idx];
      const m = block.match(/^(\\[语音\\] \\[\\d+,\\d+\\])(.)/m);
      if (!m) return { error: '找不到可改字', idx };
      const oldCh = m[2];
      const newCh = oldCh === '测' ? '试' : '测';
      blocks[idx] = block.replace(m[0], m[1] + newCh);
      const val = blocks.join('\\n\\n');
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      set.call(ta, val);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return { idx, oldCh, newCh };
    })()`);
    if (editInfo.error) fail(editInfo.error);
    await waitFor(`window.__preEditorState().textDirty === true`, 5000, '文本变脏');
    const dirtyUi = await evaluate(`(() => ({ state: __preEditorState().editorState,
      syncDisabled: __preEditorState().btnSyncDisabled,
      editorSyncDisabled: __preEditorState().btnEditorSyncDisabled }))()`);
    check('编辑后角标 = 未提交锁定', dirtyUi.state === '未提交 · 波形区已锁定', JSON.stringify(dirtyUi));
    check('编辑后两个保存按钮可用', dirtyUi.syncDisabled === false && dirtyUi.editorSyncDisabled === false, JSON.stringify(dirtyUi));

    const saved = await evaluate(`window.__saveAll().then(ok => ({ ok, s: __preEditorState() }))`);
    check('保存成功', saved.ok === true, JSON.stringify(saved).slice(0, 300));
    check('保存后角标 = 已保存', saved.s.editorState === '已保存' && saved.s.textDirty === false, JSON.stringify(saved.s).slice(0, 300));

    const doc = await (await fetch(`${base}/api/projects/${encodeURIComponent(PROJECT_NAME)}/lyrics`)).json();
    check('落盘首字已更新', doc.lines[editInfo.idx] && doc.lines[editInfo.idx].words[0].char === editInfo.newCh,
      JSON.stringify((doc.lines[editInfo.idx] || {}).words && doc.lines[editInfo.idx].words[0]));

    const exp = await fetch(`${base}/api/projects/${encodeURIComponent(PROJECT_NAME)}/lyrics/export`);
    const expText = await exp.text();
    check('导出 200', exp.status === 200, String(exp.status));
    check('导出为 QRC 壳', expText.startsWith('<QrcInfos>'), expText.slice(0, 40));
    check('导出含改动字', expText.includes(editInfo.newCh + '('), editInfo.newCh);
    check('导出文件名头正确', (exp.headers.get('content-disposition') || '').includes("filename*=UTF-8''"),
      exp.headers.get('content-disposition'));

    /* D14 已废：文本框里改 [语音] 括号不影响落盘窗口，win_* 恒等于首末字（只验不报错） */
    const wideWin = await evaluate(`(() => {
      const ta = document.getElementById('draftEditor');
      const blocks = ta.value.split('\\n\\n');
      const m = blocks[${editInfo.idx}].match(/^(\\[语音\\] \\[)(\\d+),(\\d+)\\]/m);
      if (!m) return { error: '找不到 [语音] 括号' };
      const s = Number(m[2]);
      const d = Number(m[3]);
      const ns = Math.max(0, s - 50);
      const nd = d + 100;
      blocks[${editInfo.idx}] = blocks[${editInfo.idx}].replace(m[0], m[1] + ns + ',' + nd + ']');
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      set.call(ta, blocks.join('\\n\\n'));
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return { ns, nd, end: ns + nd };
    })()`);
    if (wideWin.error) fail(wideWin.error);
    const wideSave = await evaluate(`window.__saveAll().then(ok => ({ ok, undo: __editState().undo }))`);
    check('改宽 [语音] 窗口后保存成功', wideSave.ok === true, JSON.stringify(wideSave));
    check('提交后模型撤销栈已清空', wideSave.undo === 0, String(wideSave.undo));
    const diskWide = await (await fetch(`${base}/api/projects/${encodeURIComponent(PROJECT_NAME)}/lyrics`)).json();
    check('落盘 win_* = 首末字（手改的括号被重算）',
      diskWide.lines[editInfo.idx].win_start_ms === diskWide.lines[editInfo.idx].start_ms &&
      diskWide.lines[editInfo.idx].win_end_ms === diskWide.lines[editInfo.idx].end_ms,
      JSON.stringify([diskWide.lines[editInfo.idx].win_start_ms, diskWide.lines[editInfo.idx].end_ms]));
    const cleanSave = await evaluate(`window.__saveAll().then(ok => ok)`);
    const diskClean = await (await fetch(`${base}/api/projects/${encodeURIComponent(PROJECT_NAME)}/lyrics`)).json();
    check('文本干净再保存：win_* 仍等于首末字', cleanSave === true &&
      diskClean.lines[editInfo.idx].win_start_ms === diskClean.lines[editInfo.idx].start_ms &&
      diskClean.lines[editInfo.idx].win_end_ms === diskClean.lines[editInfo.idx].end_ms,
      JSON.stringify([diskWide.lines[editInfo.idx].win_start_ms, diskClean.lines[editInfo.idx].win_start_ms]));
    const undoBefore = await evaluate(`JSON.stringify(__lyricsState())`);
    await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true, bubbles: true, cancelable: true }))`);
    await sleep(200);
    const undoAfter = await evaluate(`JSON.stringify(__lyricsState())`);
    check('提交后 Ctrl+Z 不会改回旧模型', undoBefore === undoAfter);

    /* 自动校正（D19）：文本里把一个字的 start 提前 3ms 造行内交叉，保存应被吸收并入「已自动校正」 */
    const fixEdit = await evaluate(`(() => {
      const ta = document.getElementById('draftEditor');
      const blocks = ta.value.split('\\n\\n');
      for (let i = 0; i < blocks.length; i++) {
        const lines = blocks[i].split('\\n');
        const li = lines.findIndex((x) => x.trim().startsWith('[语音]'));
        if (li < 0) continue;
        let n = 0;
        let changed = false;
        lines[li] = lines[li].replace(/\\((\\d+),(\\d+)\\)/g, (mm, st, du) => {
          n++;
          if (n !== 2) return mm;
          changed = true;
          return '(' + (Number(st) - 3) + ',' + du + ')';
        });
        if (!changed) continue;
        blocks[i] = lines.join('\\n');
        const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        set.call(ta, blocks.join('\\n\\n'));
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        const toks = lines[li].match(/\\(\\d+,\\d+\\)/g);
        return { block: i, secondStart: Number(toks[1].match(/\\d+/)[0]) };
      }
      return { error: '找不到有两个 token 的 [语音] 行' };
    })()`);
    if (fixEdit.error) fail(fixEdit.error);
    const fixPre = await evaluate(`__runPrecheck()`);
    check('行内 3ms 交叉预检不报（已被自动校正）', !fixPre.some((i) => i.code === 'L1'),
      JSON.stringify(fixPre).slice(0, 300));
    const fixSave = await evaluate(`window.__saveAll().then(ok => ({ ok }))`);
    check('行内 3ms 交叉保存成功', fixSave.ok === true, JSON.stringify(fixSave).slice(0, 300));
    const fixChip = await evaluate(`(() => {
      const c = document.getElementById('autoFixChip');
      return { hidden: c.hidden, text: c.textContent, title: c.title };
    })()`);
    check('「已自动校正」标签出现',
      fixChip.hidden === false && /已自动校正 \d+ 处/.test(fixChip.text), JSON.stringify(fixChip));
    const fixSeam = await evaluate(`(() => {
      const blocks = document.getElementById('draftEditor').value.split('\\n\\n');
      for (let i = 0; i < blocks.length; i++) {
        const lines = blocks[i].split('\\n');
        const li = lines.findIndex((x) => x.trim().startsWith('[语音]'));
        if (li < 0) continue;
        const toks = lines[li].match(/\\(\\d+,\\d+\\)/g) || [];
        if (toks.length < 2) continue;
        const p = (t) => t.slice(1, -1).split(',').map(Number);
        const a = p(toks[0]);
        const b = p(toks[1]);
        return { aEnd: a[0] + a[1], bStart: b[0] };
      }
      return { error: '找不到两个 token 的行' };
    })()`);
    check('自动校正后首尾相接（前字 end == 后字 start）',
      fixSeam.aEnd === fixSeam.bStart, JSON.stringify(fixSeam));

    /* 波形改首字 -> 窗口必须当场同步；再切到文本改字，保存不能被自己生成的旧括号拦住 */
    const waveEdit = await evaluate(`(() => {
      const st = __curState();
      if (st.line !== 0 || st.word !== 0) __barClickWord(0, 0);
      const before = __lyricsState()[0];
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '[', code: 'BracketLeft', bubbles: true, cancelable: true }));
      const after = __lyricsState()[0];
      return { beforeStart: before.start_ms, afterStart: after.start_ms, winStart: after.win_start_ms };
    })()`);
    await sleep(150); /* 等 renderPreText 把新括号写回文本框 */
    check('波形改首字后 win_* 立即同步',
      waveEdit.afterStart === waveEdit.beforeStart - 10 && waveEdit.winStart === waveEdit.afterStart,
      JSON.stringify(waveEdit));
    const waveTextEdit = await evaluate(`(() => {
      const ta = document.getElementById('draftEditor');
      const blocks = ta.value.split('\\n\\n');
      const m = blocks[0].match(/^(\\[语音\\] \\[\\d+,\\d+\\])(.)/m);
      if (!m) return { error: '找不到可改字' };
      const oldCh = m[2];
      const newCh = oldCh === '波' ? '浪' : '波';
      blocks[0] = blocks[0].replace(m[0], m[1] + newCh);
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      set.call(ta, blocks.join('\\n\\n'));
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return { oldCh, newCh };
    })()`);
    if (waveTextEdit.error) fail(waveTextEdit.error);
    const waveSave = await evaluate(`window.__saveAll().then(ok => ({ ok, s: __preEditorState() }))`);
    check('波形改完切文本改字仍可保存', waveSave.ok === true, JSON.stringify(waveSave).slice(0, 400));
    const diskWave = await (await fetch(`${base}/api/projects/${encodeURIComponent(PROJECT_NAME)}/lyrics`)).json();
    check('波形编辑后的窗口与字已落盘',
      diskWave.lines[0].win_start_ms === waveEdit.afterStart &&
      diskWave.lines[0].words[0].char === waveTextEdit.newCh,
      JSON.stringify([diskWave.lines[0].win_start_ms, diskWave.lines[0].words[0].char]));

    // ---------- 切区双向自动保存（D6）：离开区不按保存也落盘 ----------
    /*  waveform -> editor：波形区微调后点文本区，模型必须自动落盘 */
    await evaluate(`document.getElementById('lineList').dispatchEvent(
      new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`);
    check('切区用例起点：当前在波形区', (await evaluate(`__preEditorState().activeZone`)) === 'wave',
      await evaluate(`__preEditorState().activeZone`));
    await evaluate(`(() => {
      const st = __editState();
      if (st.line !== 0 || st.word !== 0) __barClickWord(0, 0);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: ']', code: 'BracketRight', bubbles: true, cancelable: true }));
    })()`);
    const leaveWave = await evaluate(`({ dirty: __preEditorState().dirty, start: __lyricsState()[0].words[0].start_ms })`);
    check('波形区微调后模型变脏（未保存）', leaveWave.dirty === true, JSON.stringify(leaveWave));
    await evaluate(`document.getElementById('editorPanel').dispatchEvent(
      new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`);
    await waitFor(`__preEditorState().activeZone === 'editor' && !__preEditorState().dirty`, 8000,
      '波形区 -> 文本区自动保存');
    check('切到文本区后角标 = 已保存', (await evaluate(`__preEditorState().editorState`)) === '已保存',
      await evaluate(`__preEditorState().editorState`));
    const diskLeaveWave = await (await fetch(`${base}/api/projects/${encodeURIComponent(PROJECT_NAME)}/lyrics`)).json();
    check('波形区 -> 文本区：磁盘已含微调后的时间',
      diskLeaveWave.lines[0].words[0].start_ms === leaveWave.start,
      JSON.stringify([diskLeaveWave.lines[0].words[0].start_ms, leaveWave.start]));

    /*  editor -> waveform：文本框改字后点波形区，同样自动提交落盘 */
    const leaveEditor = await evaluate(`(() => {
      const ta = document.getElementById('draftEditor');
      const blocks = ta.value.split('\\n\\n');
      const m = blocks[0].match(/^(\\[语音\\] \\[\\d+,\\d+\\])(.)/m);
      if (!m) return { error: '找不到可改字' };
      const oldCh = m[2];
      const newCh = oldCh === '返' ? '回' : '返';
      blocks[0] = blocks[0].replace(m[0], m[1] + newCh);
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      set.call(ta, blocks.join('\\n\\n'));
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return { oldCh, newCh };
    })()`);
    if (leaveEditor.error) fail(leaveEditor.error);
    await waitFor(`__preEditorState().textDirty === true`, 5000, '文本框变脏');
    check('切区用例起点：当前在文本区', (await evaluate(`__preEditorState().activeZone`)) === 'editor',
      await evaluate(`__preEditorState().activeZone`));
    await evaluate(`document.getElementById('lineList').dispatchEvent(
      new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`);
    await waitFor(`__preEditorState().activeZone === 'wave' && !__preEditorState().dirty && !__preEditorState().textDirty`,
      8000, '文本区 -> 波形区自动保存');
    check('切到波形区后角标 = 已保存', (await evaluate(`__preEditorState().editorState`)) === '已保存',
      await evaluate(`__preEditorState().editorState`));
    const diskLeaveEditor = await (await fetch(`${base}/api/projects/${encodeURIComponent(PROJECT_NAME)}/lyrics`)).json();
    check('文本区 -> 波形区：磁盘已含改后的字',
      diskLeaveEditor.lines[0].words[0].char === leaveEditor.newCh,
      JSON.stringify([diskLeaveEditor.lines[0].words[0].char, leaveEditor.newCh]));

    // ---------- 提交语义：复制块 -> 保存被拦 -> 修对 -> 保存 -> 重载 ----------
    const beforeCopy = await evaluate(`__editState()`);
    const copied = await evaluate(`(() => {
      const ta = document.getElementById('draftEditor');
      const blocks = ta.value.split('\\n\\n');
      blocks.splice(3, 0, blocks[2]);
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      set.call(ta, blocks.join('\\n\\n'));
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return { blocks: blocks.length, voices: (ta.value.match(/^\\[语音\\]/gm) || []).length };
    })()`);
    check('复制块后文本语音行 = 模型行 + 1', copied.voices === beforeCopy.lines + 1,
      `${copied.voices} vs ${beforeCopy.lines + 1}`);

    const preSummary = await evaluate(`(() => { __runPrecheck(); return __lintSummary(); })()`);
    check('预检右上角写出位置和类型',
      preSummary.hidden === false && preSummary.text.includes('第 3–4 块') &&
      preSummary.text.includes('行时间重叠'), JSON.stringify(preSummary));
    check('预检浮层列出全部问题', preSummary.items.length >= 1, JSON.stringify(preSummary.items));
    const popOpen = await evaluate(`(() => { document.getElementById('lintSummary').click(); return __lintSummary().popHidden; })()`);
    check('点摘要展开问题浮层', popOpen === false);
    const popLocated = await evaluate(`(() => {
      document.querySelector('#lintPopList .lint-item').click();
      return { block: __preEditorState().lastPreBlock, pop: __lintSummary().popHidden, view: __waveState() };
    })()`);
    check('点问题条目定位到块并收起浮层', popLocated.block === 4 && popLocated.pop === true, JSON.stringify(popLocated));

    /* 问题定位 = 显式跳转：同一行也要强制缩放（1.0.2）。
     * 该问题所在行已超出 20s 素材，定位落的是尾部夹取窗口；先滚轮缩小再点同一条，
     * 视口必须被拉回该窗口（若 zoomAll 丢失，同一行不会缩放，这条会失败）。 */
    const popSameLine = await evaluate(`(() => {
      const cv = document.getElementById('waveCanvas');
      const r = cv.getBoundingClientRect();
      cv.dispatchEvent(new WheelEvent('wheel', {
        deltaY: 600, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
        bubbles: true, cancelable: true
      }));
      const zoomedOut = __waveState();
      document.getElementById('lintSummary').click();            /* 重新展开浮层 */
      document.querySelector('#lintPopList .lint-item').click();  /* 再点同一条（同一块） */
      return { zoomedOut, st: __waveState() };
    })()`);
    check('问题定位同行也强制缩放',
      popSameLine.zoomedOut.spanMs > popLocated.view.spanMs &&
      popSameLine.st.pxPerMs === popLocated.view.pxPerMs &&
      Math.abs(popSameLine.st.viewStartMs - popLocated.view.viewStartMs) < 0.001,
      JSON.stringify([popLocated.view, popSameLine]));

    const blocked = await evaluate(`window.__saveAll().then(ok => ({
      ok, s: __preEditorState(), lint: __draftLint(), edit: __editState(),
      gutter: __gutterState().numbers.length, summary: __lintSummary()
    }))`);
    check('被拦后右上角摘要仍在', blocked.summary.hidden === false &&
      blocked.summary.text.includes('第 3–4 块'), JSON.stringify(blocked.summary));
    check('复制块后保存被拦', blocked.ok === false, JSON.stringify(blocked).slice(0, 400));
    check('被拦后 #draftLint 显示第一条问题', blocked.lint.hidden === false && blocked.lint.text.length > 0,
      JSON.stringify(blocked.lint));
    check('被拦后角标 = 问题数', /^\d+ 个问题$/.test(blocked.s.editorState), blocked.s.editorState);
    check('被拦后左列表标题标出文本语音行数',
      blocked.s.lineCount.includes('文本') && blocked.s.lineCount.includes('未提交'), blocked.s.lineCount);
    check('被拦后模型行数不变', blocked.edit.lines === beforeCopy.lines, `${blocked.edit.lines} vs ${beforeCopy.lines}`);
    check('被拦后行号槽按文本显示 N+1', blocked.gutter === beforeCopy.lines + 1,
      `${blocked.gutter} vs ${beforeCopy.lines + 1}`);
    check('被拦后波形区锁定', blocked.s.locked === true);
    const diskAfterBlock = await (await fetch(`${base}/api/projects/${encodeURIComponent(PROJECT_NAME)}/lyrics`)).json();
    check('被拦后磁盘 lyrics.json 未变', (diskAfterBlock.lines || []).length === beforeCopy.lines,
      `${(diskAfterBlock.lines || []).length} vs ${beforeCopy.lines}`);

    /* 切区闸门：文本校验不过时，从文本区点波形区不能切过去（自动保存不能绕过校验） */
    const gateBefore = await evaluate(`({ model: JSON.stringify(__lyricsState()), playhead: __preEditorState().playhead })`);
    await evaluate(`document.getElementById('editorPanel').dispatchEvent(
      new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`);
    check('校验不过时仍可进入文本区改错', (await evaluate(`__preEditorState().activeZone`)) === 'editor',
      await evaluate(`__preEditorState().activeZone`));
    await evaluate(`document.getElementById('waveCanvas').dispatchEvent(
      new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`);
    const gateAfter = await evaluate(`({ zone: __preEditorState().activeZone,
      textDirty: __preEditorState().textDirty, model: JSON.stringify(__lyricsState()),
      playhead: __preEditorState().playhead })`);
    check('文本校验不过：点波形区不切区、不 seek、模型不变',
      gateAfter.zone === 'editor' && gateAfter.textDirty === true &&
      gateAfter.model === gateBefore.model && gateAfter.playhead === gateBefore.playhead,
      JSON.stringify({ zone: gateAfter.zone, textDirty: gateAfter.textDirty,
        modelSame: gateAfter.model === gateBefore.model,
        playhead: [gateBefore.playhead, gateAfter.playhead] }));
    await evaluate(`document.getElementById('lineList').dispatchEvent(
      new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`);
    check('修正前重复点波形区仍被闸门挡住', (await evaluate(`__preEditorState().activeZone`)) === 'editor',
      await evaluate(`__preEditorState().activeZone`));

    /* 锁定期：键盘改字 / 波形边界拖拽都必须无效（真实鼠标事件，走 zone 拦截） */
    const lockProbe = await evaluate(`(() => {
      __barClickWord(2, 0);
      const before = __lyricsState();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Insert', code: 'Insert', bubbles: true, cancelable: true }));
      return { before, after: __lyricsState() };
    })()`);
    check('锁定期 Insert 不改模型', JSON.stringify(lockProbe.before) === JSON.stringify(lockProbe.after));

    const dragProbe = await evaluate(`(() => {
      const s = __waveState();
      const l = __lyricsState()[2];
      const r = document.getElementById('waveCanvas').getBoundingClientRect();
      return {
        x: (l.words[0].start_ms - s.viewStartMs) * s.pxPerMs,
        y: r.height / 2,
        before: __lyricsState()
      };
    })()`);
    await drag('#waveCanvas', dragProbe.x, dragProbe.y, 18);
    const dragAfter = await evaluate(`__lyricsState()`);
    check('锁定期拖波形边界不改模型', JSON.stringify(dragAfter) === JSON.stringify(dragProbe.before));

    /* 改对：删掉复制块，追加一条时间接在末尾的新行（唯一合法位置） */
    const fixedText = await evaluate(`(() => {
      const ta = document.getElementById('draftEditor');
      const blocks = ta.value.split('\\n\\n');
      blocks.splice(3, 1);
      const lines = __lyricsState();
      const t = lines[lines.length - 1].end_ms + 1000;
      blocks.push('[语音] [' + t + ',1000]测(' + t + ',500)试(' + (t + 500) + ',500)');
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      set.call(ta, blocks.join('\\n\\n'));
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return { t, blocks: blocks.length, voices: (ta.value.match(/^\\[语音\\]/gm) || []).length };
    })()`);
    check('修对后文本语音行 = 模型行 + 1', fixedText.voices === beforeCopy.lines + 1,
      `${fixedText.voices} vs ${beforeCopy.lines + 1}`);

    const fixedSave = await evaluate(`window.__saveAll().then(ok => ({
      ok, s: __preEditorState(), lint: __draftLint(), edit: __editState()
    }))`);
    check('修正时间后保存成功', fixedSave.ok === true, JSON.stringify(fixedSave).slice(0, 400));
    check('保存后模型 = N+1 且解锁', fixedSave.edit.lines === beforeCopy.lines + 1 && fixedSave.s.locked === false,
      JSON.stringify(fixedSave.edit) + ' / locked=' + fixedSave.s.locked);
    check('保存后 #draftLint 收起', fixedSave.lint.hidden === true, JSON.stringify(fixedSave.lint));
    check('保存后角标 = 已保存', fixedSave.s.editorState === '已保存', fixedSave.s.editorState);

    await send('Page.navigate', { url: base + '/#/p/' + encodeURIComponent(PROJECT_NAME) });
    await waitFor(`document.readyState === 'complete'`, 20000, '重载工程');
    await waitFor(`typeof window.__preEditorState === 'function' && __editState().lines === ${beforeCopy.lines + 1}`,
      30000, '重载后行数');
    const reloaded = await evaluate(`(() => {
      const ls = __lyricsState();
      let mono = true;
      for (let i = 1; i < ls.length; i++) if (ls[i - 1].end_ms > ls[i].start_ms) mono = false;
      return { n: ls.length, mono, last: ls[ls.length - 1].text };
    })()`);
    check('重载后仍是 N+1 行', reloaded.n === beforeCopy.lines + 1, `${reloaded.n} vs ${beforeCopy.lines + 1}`);
    check('重载后行序时间单调', reloaded.mono === true);
    check('重载后新增行内容保留', reloaded.last === '测试', reloaded.last);

    // ---------- 文本框行首增删字 -> [语音] 窗口自动跟随（方案 §6.2） ----------
    const headAdd = await evaluate(`(() => {
      const ta = document.getElementById('draftEditor');
      const blocks = ta.value.split('\\n\\n');
      const line = __lyricsState()[0];
      const bm = blocks[0].match(/^(\\[语音\\] \\[)(\\d+),(\\d+)(\\].*)$/m);
      if (!bm) return { error: '找不到块 0 的 [语音] 括号' };
      const typedS = Number(bm[2]);
      const typedD = Number(bm[3]);
      const end = typedS + typedD;
      const ws = line.words[0].start_ms;
      const ns = Math.max(0, Math.min(typedS, ws) - 400);
      const nd = Math.max(1, ws - ns);
      blocks[0] = blocks[0].replace(bm[0],
        bm[1] + typedS + ',' + typedD + ']' + '新(' + ns + ',' + nd + ')' + bm[4].slice(1));
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      set.call(ta, blocks.join('\\n\\n'));
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return { typedS, typedD, end, ws, ns, nd };
    })()`);
    if (headAdd.error) fail(headAdd.error);
    const headPre = await evaluate(`__runPrecheck()`);
    check('行首添字预检无 L1', !headPre.some((i) => i.code === 'L1'), JSON.stringify(headPre).slice(0, 400));
    const headSave = await evaluate(`window.__saveAll().then(ok => ({ ok }))`);
    check('行首添字保存成功', headSave.ok === true, JSON.stringify(headSave).slice(0, 300));
    const headText = await evaluate(`(() => {
      const blocks = document.getElementById('draftEditor').value.split('\\n\\n');
      const m = blocks[0].match(/^\\[语音\\] \\[(\\d+),(\\d+)\\]/m);
      return { s: Number(m[1]), e: Number(m[1]) + Number(m[2]) };
    })()`);
    check('行首添字后文本框括号自动扩展',
      headText.s === headAdd.ns && headText.e === headAdd.end, JSON.stringify([headText, headAdd]));
    const diskHead = await (await fetch(`${base}/api/projects/${encodeURIComponent(PROJECT_NAME)}/lyrics`)).json();
    check('行首添字后的窗口已落盘',
      diskHead.lines[0].win_start_ms === headAdd.ns && diskHead.lines[0].win_end_ms === headAdd.end,
      JSON.stringify([diskHead.lines[0].win_start_ms, diskHead.lines[0].win_end_ms]));

    const headLines = await evaluate(`__editState().lines`);
    await send('Page.navigate', { url: base + '/#/p/' + encodeURIComponent(PROJECT_NAME) });
    await waitFor(`document.readyState === 'complete'`, 20000, '行首添字后重载');
    await waitFor(`typeof window.__preEditorState === 'function' && __editState().lines === ${headLines}`,
      30000, '行首添字重载后行数');
    const headReloaded = await evaluate(`(() => {
      const l = __lyricsState()[0];
      const blocks = document.getElementById('draftEditor').value.split('\\n\\n');
      const m = blocks[0].match(/^\\[语音\\] \\[(\\d+),(\\d+)\\]/m);
      return { winStart: l.win_start_ms, winEnd: l.win_end_ms,
        textS: Number(m[1]), textE: Number(m[1]) + Number(m[2]) };
    })()`);
    check('行首添字重载后窗口与文本一致',
      headReloaded.winStart === headAdd.ns && headReloaded.winEnd === headAdd.end &&
      headReloaded.textS === headAdd.ns && headReloaded.textE === headAdd.end,
      JSON.stringify(headReloaded));

    const headDel = await evaluate(`(() => {
      const ta = document.getElementById('draftEditor');
      const blocks = ta.value.split('\\n\\n');
      const bm = blocks[0].match(/^(\\[语音\\] \\[)(\\d+),(\\d+)\\](.*)$/m);
      if (!bm) return { error: '找不到块 0 的 [语音] 括号' };
      const beforeS = Number(bm[2]);
      const beforeD = Number(bm[3]);
      const tm = bm[4].match(/^([^()]*)\\((\\d+),(\\d+)\\)([\\s\\S]*)$/);
      if (!tm) return { error: '找不到块 0 的首个 token' };
      const next = tm[4].match(/^[^()]*\\((\\d+),(\\d+)\\)/);
      if (!next) return { error: '块 0 只有一个 token' };
      blocks[0] = blocks[0].replace(bm[0], bm[1] + beforeS + ',' + beforeD + ']' + tm[4]);
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      set.call(ta, blocks.join('\\n\\n'));
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return { beforeS, beforeD, beforeE: beforeS + beforeD, newStart: Number(next[1]) };
    })()`);
    if (headDel.error) fail(headDel.error);
    const delPre = await evaluate(`__runPrecheck()`);
    check('删行首 token 预检无 L1', !delPre.some((i) => i.code === 'L1'), JSON.stringify(delPre).slice(0, 400));
    const delSave = await evaluate(`window.__saveAll().then(ok => ({ ok }))`);
    check('删除行首 token 保存成功', delSave.ok === true, JSON.stringify(delSave).slice(0, 300));
    const delText = await evaluate(`(() => {
      const blocks = document.getElementById('draftEditor').value.split('\\n\\n');
      const m = blocks[0].match(/^\\[语音\\] \\[(\\d+),(\\d+)\\]/m);
      return { s: Number(m[1]), e: Number(m[1]) + Number(m[2]) };
    })()`);
    check('删除行首 token 后括号收紧、持续时间变短',
      delText.s === headDel.newStart && delText.e === headDel.beforeE &&
      delText.e - delText.s < headDel.beforeE - headDel.beforeS,
      JSON.stringify([delText, headDel]));
    const diskDel = await (await fetch(`${base}/api/projects/${encodeURIComponent(PROJECT_NAME)}/lyrics`)).json();
    check('删除行首 token 后的窗口已落盘',
      diskDel.lines[0].win_start_ms === headDel.newStart && diskDel.lines[0].win_end_ms === headDel.beforeE,
      JSON.stringify([diskDel.lines[0].win_start_ms, diskDel.lines[0].win_end_ms]));

    // ---------- 键盘编辑 / 撤销 ----------
    const press = (key, code, mods = {}) => evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', ${JSON.stringify({ key, code, bubbles: true, cancelable: true, ...mods })}))`);
    await evaluate(`__barClickWord(0, 0)`);
    const k0 = await evaluate(`__editState()`);
    await press('Insert', 'Insert');
    await sleep(300);
    const k1 = await evaluate(`__editState()`);
    check('Insert 添字', k1.words === k0.words + 1, `${k0.words} -> ${k1.words}`);
    await press('z', 'KeyZ', { ctrlKey: true });
    await sleep(300);
    const k2 = await evaluate(`__editState()`);
    check('Ctrl+Z 撤销添字', k2.words === k0.words, `${k1.words} -> ${k2.words}`);
    check('撤销栈已减少', k2.undo < k1.undo, `${k1.undo} -> ${k2.undo}`);

    // ---------- 前/后添字按钮：默认占位符 = 「※」 ----------
    const addPrev = await evaluate(`(() => {
      const lines = __lyricsState();
      let li = lines.findIndex(l => l.words && l.words.length >= 2);
      if (li < 0) li = 0;
      const st = __editState();
      if (!(st.line === li && st.word === 0)) __barClickWord(li, 0);
      const btn = document.getElementById('btnAddWordPrev');
      const before = __lyricsState()[li].words.map(w => w.char);
      /* 先补 mousedown（真实点击会先派发），清掉可能残留的"吞点击"标记 */
      btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      btn.click();
      const ws = __lyricsState()[li].words;
      return { li, enabled: !btn.disabled, before, chars: ws.map(w => w.char), sel: __editState() };
    })()`);
    check('前添字按钮可用', addPrev.enabled === true, JSON.stringify(addPrev));
    check('前添字：字数 +1 且插入「※」',
      addPrev.chars.length === addPrev.before.length + 1 && addPrev.chars[0] === '※', JSON.stringify(addPrev));
    check('前添字后选中新字', addPrev.sel.line === addPrev.li && addPrev.sel.word === 0, JSON.stringify(addPrev.sel));
    await press('z', 'KeyZ', { ctrlKey: true });
    await sleep(250);

    /* 后添字·有空隙（gap≥50）：新字填满空隙，当前字与后字时间都不动。
     * 导入预处理会把相邻字压成首尾相接（空隙 0），先用 Shift+; 把首字尾巴提前 3×50ms 造出空隙。 */
    const gapSetup = await evaluate(`(() => {
      const lines = __lyricsState();
      const li = lines.findIndex(l => l.words && l.words.length >= 2);
      const st = __editState();
      if (!(st.line === li && st.word === 0)) __barClickWord(li, 0);
      return { li };
    })()`);
    for (let i = 0; i < 3; i++) { await press(';', 'Semicolon', { shiftKey: true }); await sleep(120); }
    const addNext = await evaluate(`(() => {
      const li = ${gapSetup.li};
      const st = __editState();
      if (!(st.line === li && st.word === 0)) __barClickWord(li, 0);
      const btn = document.getElementById('btnAddWordNext');
      const before = JSON.parse(JSON.stringify(__lyricsState()[li].words));
      const gap = before[1].start_ms - before[0].end_ms;
      if (gap < 50) return { error: '造空隙失败 gap=' + gap };
      btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      btn.click();
      const after = JSON.parse(JSON.stringify(__lyricsState()[li].words));
      return { li, wi: 0, gap, enabled: !btn.disabled, before, after, sel: __editState() };
    })()`);
    check('后添字按钮可用', addNext.enabled === true, JSON.stringify(addNext).slice(0, 400));
    check('后添字（有空隙）：新字填满空隙，前后字时间不动',
      !addNext.error && addNext.after.length === addNext.before.length + 1 &&
      addNext.after[addNext.wi + 1].char === '※' &&
      addNext.after[addNext.wi].start_ms === addNext.before[addNext.wi].start_ms &&
      addNext.after[addNext.wi].end_ms === addNext.before[addNext.wi].end_ms &&
      addNext.after[addNext.wi + 1].start_ms === addNext.before[addNext.wi].end_ms &&
      addNext.after[addNext.wi + 1].end_ms === addNext.before[addNext.wi + 1].start_ms &&
      addNext.after[addNext.wi + 2].start_ms === addNext.before[addNext.wi + 1].start_ms &&
      addNext.after[addNext.wi + 2].end_ms === addNext.before[addNext.wi + 1].end_ms,
      JSON.stringify(addNext).slice(0, 600));
    check('后添字后选中新字', addNext.sel.line === addNext.li && addNext.sel.word === addNext.wi + 1, JSON.stringify(addNext.sel));
    /* 撤销插入 + 3 次字尾微调，回到原模型 */
    for (let i = 0; i < 4; i++) { await press('z', 'KeyZ', { ctrlKey: true }); await sleep(120); }

    /* 后添字·紧贴（gap<50）：分当前字后 40%（镜像前添字），后字完全不动 */
    const addTight = await evaluate(`(() => {
      const lines = __lyricsState();
      let li = -1, wi = -1;
      for (let i = 0; i < lines.length && li < 0; i++) {
        const ws = lines[i].words || [];
        for (let k = 0; k + 1 < ws.length; k++) {
          if (ws[k + 1].start_ms - ws[k].end_ms < 50 && ws[k].end_ms - ws[k].start_ms >= 3) { li = i; wi = k; break; }
        }
      }
      if (li < 0) return { error: '找不到紧贴的字对' };
      const st = __editState();
      if (!(st.line === li && st.word === wi)) __barClickWord(li, wi);
      const btn = document.getElementById('btnAddWordNext');
      const before = JSON.parse(JSON.stringify(__lyricsState()[li].words));
      btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      btn.click();
      const after = JSON.parse(JSON.stringify(__lyricsState()[li].words));
      return { li, wi, before, after, sel: __editState() };
    })()`);
    check('后添字（紧贴）：分当前字后 40%，后字时间不动',
      !addTight.error && addTight.after.length === addTight.before.length + 1 &&
      addTight.after[addTight.wi + 1].char === '※' &&
      addTight.after[addTight.wi].start_ms === addTight.before[addTight.wi].start_ms &&
      addTight.after[addTight.wi].end_ms < addTight.before[addTight.wi].end_ms &&
      addTight.after[addTight.wi].end_ms === addTight.after[addTight.wi + 1].start_ms &&
      addTight.after[addTight.wi + 1].end_ms === addTight.before[addTight.wi + 1].start_ms &&
      addTight.after[addTight.wi + 2].start_ms === addTight.before[addTight.wi + 1].start_ms &&
      addTight.after[addTight.wi + 2].end_ms === addTight.before[addTight.wi + 1].end_ms,
      JSON.stringify(addTight).slice(0, 600));
    await press('z', 'KeyZ', { ctrlKey: true });
    await sleep(250);

    /* 行末后添字：分走末字后 40%，不占窗口余量（前添字行首不用窗口余量的镜像） */
    const addTail = await evaluate(`(() => {
      const lines = __lyricsState();
      let li = lines.findIndex(l => l.words && l.words.length >= 2);
      if (li < 0) li = 0;
      const last = __lyricsState()[li].words.length - 1;
      const st = __editState();
      if (!(st.line === li && st.word === last)) __barClickWord(li, last);
      const btn = document.getElementById('btnAddWordNext');
      const lineBefore = __lyricsState()[li];
      const before = JSON.parse(JSON.stringify(lineBefore.words));
      btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      btn.click();
      const lineAfter = __lyricsState()[li];
      return {
        li, last, lineEndBefore: lineBefore.end_ms, lineEndAfter: lineAfter.end_ms,
        winEndBefore: lineBefore.win_end_ms, winEndAfter: lineAfter.win_end_ms,
        before, after: JSON.parse(JSON.stringify(lineAfter.words)), sel: __editState()
      };
    })()`);
    check('行末后添字：分末字后 40%，行/窗口终点不变',
      addTail.after.length === addTail.before.length + 1 &&
      addTail.after[addTail.last + 1].char === '※' &&
      addTail.after[addTail.last].start_ms === addTail.before[addTail.last].start_ms &&
      addTail.after[addTail.last].end_ms === addTail.after[addTail.last + 1].start_ms &&
      addTail.after[addTail.last + 1].end_ms === addTail.before[addTail.last].end_ms &&
      addTail.lineEndAfter === addTail.lineEndBefore &&
      addTail.winEndAfter === addTail.winEndBefore,
      JSON.stringify(addTail).slice(0, 600));
    check('行末后添字后选中新字',
      addTail.sel.line === addTail.li && addTail.sel.word === addTail.last + 1, JSON.stringify(addTail.sel));
    await press('z', 'KeyZ', { ctrlKey: true });
    await sleep(250);
    /* 恢复后续用例的前提：当前选中 = 第 0 行第 0 字 */
    await evaluate(`(() => { const st = __editState(); if (!(st.line === 0 && st.word === 0)) __barClickWord(0, 0); })()`);

    /* 改字入口不能输入 ASCII 括号：QRC 用 `字(start,dur)` 分隔，括号会破坏导出/回解析 */
    const parenBefore = await evaluate(`(() => {
      __barClickWord(0, 1); /* 刚撤销后选中的是 0，再点 0 会取消选中（toggle） */
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
      return { ch: __lyricsState()[0].words[1].char, open: !document.getElementById('wordEdit').hidden };
    })()`);
    await setInput('#wordEdit', '(笑)');
    await evaluate(`document.getElementById('wordEdit').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }))`);
    await sleep(150);
    const parenAfter = await evaluate(`(() => ({ ch: __lyricsState()[0].words[1].char, hidden: document.getElementById('wordEdit').hidden }))()`);
    check('改字拒绝英文括号', parenBefore.open === true && parenAfter.ch === parenBefore.ch && parenAfter.hidden === true,
      JSON.stringify([parenBefore, parenAfter]));

    const t0 = await evaluate(`__editState()`);
    await press('Tab', 'Tab');
    await sleep(250);
    const t1 = await evaluate(`__editState()`);
    check('Tab 走字', t1.line !== t0.line || t1.word !== t0.word, JSON.stringify([t0, t1]));
    await press('ArrowDown', 'ArrowDown');
    await sleep(250);
    const t2 = await evaluate(`__editState()`);
    check('ArrowDown 换行', t2.line >= t1.line, JSON.stringify([t1, t2]));

    const fitState = await evaluate(`(() => { document.dispatchEvent(new KeyboardEvent('keydown',{key:'f',code:'KeyF',bubbles:true,cancelable:true})); return __waveState(); })()`);
    await sleep(200);
    const fit2 = await evaluate(`__waveState()`);
    check('F 整曲适配', fit2.viewStartMs === 0 && fit2.spanMs >= fitState.spanMs - 1, JSON.stringify([fitState, fit2]));
    await press('z', 'KeyZ');
    await sleep(200);
    const zoomed = await evaluate(`__waveState()`);
    check('Z 本行缩放', zoomed.spanMs <= fit2.spanMs + 1, JSON.stringify([fit2, zoomed]));

    /* ---------- 同一行内选字不重置视口（1.0.2） ---------- */
    /* 放大看细节时点同行的字，视口必须原样；只有换行（或显式跳转）才缩放 */
    await evaluate(`document.querySelector('#lineList .line-item[data-i="0"]').click()`);
    const wheelZoom = await evaluate(`(() => {
      const cv = document.getElementById('waveCanvas');
      const r = cv.getBoundingClientRect();
      const before = __waveState();
      cv.dispatchEvent(new WheelEvent('wheel', {
        deltaY: -900, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
        bubbles: true, cancelable: true
      }));
      return { before, after: __waveState() };
    })()`);
    check('滚轮放大视口', wheelZoom.after.spanMs < wheelZoom.before.spanMs, JSON.stringify([wheelZoom.before, wheelZoom.after]));

    const sameLineClick = await evaluate(`(() => {
      const st = __editState();
      __barClickWord(0, st.word === 0 ? 1 : 0);
      return __waveState();
    })()`);
    check('同一行内点字不重置视口',
      sameLineClick.pxPerMs === wheelZoom.after.pxPerMs &&
      Math.abs(sameLineClick.viewStartMs - wheelZoom.after.viewStartMs) < 0.001,
      JSON.stringify([wheelZoom.after, sameLineClick]));

    /* 跨行点击 = 缩放到目标行。测试素材只有 20s，第 2 行（start≈21.96s）已越界，
     * 所以这里验证的是 zoomToRange 的夹取 + 200ms 撑开分支；常规窗口分支由上面的
     * 滚轮/左列表用例覆盖。 */
    const crossLineClick = await evaluate(`(() => {
      const l = __lyricsState()[1];
      __barClickWord(1, 0);
      return { st: __waveState(), start: l.start_ms, end: l.end_ms };
    })()`);
    const dur = fit2.spanMs;
    let expLo = Math.max(0, Math.min(crossLineClick.start - 300, dur));
    let expHi = Math.max(0, Math.min(crossLineClick.end + 300, dur));
    if (expHi - expLo < 200) {
      const mid = (expLo + expHi) / 2;
      expLo = Math.max(0, Math.min(mid - 100, Math.max(0, dur - 200)));
      expHi = Math.min(dur, expLo + 200);
    }
    check('跨行点字缩放到新行',
      Math.abs(crossLineClick.st.viewStartMs - expLo) < 1 &&
      Math.abs(crossLineClick.st.spanMs - (expHi - expLo)) < 1 &&
      Math.abs(crossLineClick.st.viewStartMs - sameLineClick.viewStartMs) > 1,
      JSON.stringify([crossLineClick.st, { viewStartMs: expLo, spanMs: expHi - expLo }]));

    /* 左列表点当前行 = 显式跳转：同一行也要把视口拉回整行 */
    const listSameLine = await evaluate(`(() => {
      document.querySelector('#lineList .line-item[data-i="0"]').click(); /* 先回到第 1 行（跨行，强制缩放） */
      const full = __waveState();
      const cv = document.getElementById('waveCanvas');
      const r = cv.getBoundingClientRect();
      cv.dispatchEvent(new WheelEvent('wheel', {
        deltaY: -900, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
        bubbles: true, cancelable: true
      }));
      const zoomedIn = __waveState();
      document.querySelector('#lineList .line-item[data-i="0"]').click(); /* 同一行再点 */
      return { full, zoomedIn, after: __waveState() };
    })()`);
    check('左列表点当前行仍缩放到整行',
      listSameLine.zoomedIn.spanMs < listSameLine.full.spanMs &&
      listSameLine.after.pxPerMs === listSameLine.full.pxPerMs &&
      Math.abs(listSameLine.after.viewStartMs - listSameLine.full.viewStartMs) < 0.001,
      JSON.stringify([listSameLine.full, listSameLine.zoomedIn, listSameLine.after]));

    // ---------- 切轨 ----------
    await evaluate(`(() => { const s = document.getElementById('trackSel'); s.value = '0'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await waitFor(`(document.getElementById('player').getAttribute('src') || '').includes('track=0')`, 8000, '切到音轨 0');
    await waitFor(`window.__waveState() && __waveState().pxPerMs > 0`, 15000, '切轨后波形');
    check('切轨到音轨 0', await evaluate(`document.getElementById('trackSel').value === '0'`));
    await checkAudioAligned('切轨到音轨 0 后音频对齐播放头', 'track=0');
    /* 连续切轨（0 -> 1 -> 0）：上一次的 loadedmetadata seek 不得落到新轨上 */
    await evaluate(`(() => { const s = document.getElementById('trackSel'); s.value = '1'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await checkAudioAligned('连续切轨 0->1 仍对齐', 'track=1');
    await evaluate(`(() => { const s = document.getElementById('trackSel'); s.value = '0'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await checkAudioAligned('连续切轨 1->0 无旧 seek', 'track=0');

    // ---------- 返回启动页 / 重新进入 / 刷新路由 ----------
    await click('#btnHome');
    await waitFor(`!document.getElementById('startMask').classList.contains('hidden')`, 20000, '返回启动页');
    check('返回启动页清 hash', await evaluate(`location.hash === ''`), await evaluate(`location.hash`));
    check('启动页列表含工程', await evaluate(`document.querySelectorAll('#startList .start-item').length > 0`));
    await click('#startList .start-item');
    await waitFor(`decodeURIComponent(location.hash) === '#/p/${PROJECT_NAME}' && __editState().lines > 0 && __preEditorState().value.includes('[字幕]')`, 25000, '从列表重新进入');
    check('从列表重新进入工程', await evaluate(`decodeURIComponent(location.hash) === '#/p/${PROJECT_NAME}'`),
      await evaluate(`decodeURIComponent(location.hash)`));
    await checkAudioAligned('从列表重新进入后音频对齐第一句');

    await send('Page.navigate', { url: base + '/#/p/' + encodeURIComponent(PROJECT_NAME) });
    await waitFor(`document.readyState === 'complete'`, 20000, '刷新页面');
    await waitFor(`typeof window.__preEditorState === 'function' && __editState().lines > 0`, 30000, '刷新后恢复工程');
    check('刷新 #/p/<id> 恢复工程', await evaluate(`decodeURIComponent(location.hash) === '#/p/${PROJECT_NAME}' && __editState().lines > 0`));
    await checkAudioAligned('刷新 #/p/<id> 后音频对齐第一句');

    // ---------- 「字幕→语音」胶囊（方案 §8.2） ----------
    /* 光标放到第 n 块（1 起）：直接设 selectionStart，再跑一帧编辑器同步，
     * 让 S.lastPreBlock / 行号槽 / 胶囊一起更新（不依赖点击与焦点）。 */
    const gotoBlock = (n) => evaluate(`(() => {
      const ta = document.getElementById('draftEditor');
      const v = ta.value;
      const re = /^\\[语音\\]/gm;
      let m, pos = -1, k = 0;
      while ((m = re.exec(v))) { k++; if (k === ${n}) { pos = m.index; break; } }
      if (pos < 0) return -1;
      ta.selectionStart = pos;
      ta.selectionEnd = pos;
      __syncPreNav();
      return __preEditorState().lastPreBlock;
    })()`);

    /* fixture 预处理后没有天然满足条件的行（字数相等的都被自动替换成一致文本），
     * 先在第 2 块把 token 文本改成一个同字数的错字（在山东 -> 在山洞）并保存，
     * 造出「OCR 3 字 == 语音 3 字、内容不同、时间不动」的样本。 */
    const PILL_BLOCK = 2;
    check('内容已一致的块不显示胶囊（第 4 块）', (await gotoBlock(4)) === 4 &&
      (await evaluate(`__ocrCopyState().hidden`)) === true, await evaluate(`__ocrCopyState().title`));

    /* 块 1 的正向用例：fixture 第 1 块是 OCR 6 字 / 语音 5 字，把字幕改成 5 字造出同字数，
     * 验证 buildPreText 前置的空行确实给块 1 提供了槽位；测完恢复字幕原文。 */
    const b1seed = await evaluate(`(() => {
      const ta = document.getElementById('draftEditor');
      const m = ta.value.match(/^\\[字幕\\] \\[\\d+,\\d+\\]穆桂英我家住$/m);
      if (!m) return { error: '找不到第 1 块字幕行' };
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      set.call(ta, ta.value.replace(m[0], m[0].replace('穆桂英我家住', '穆桂英家住')));
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return { ok: true };
    })()`);
    if (b1seed.error) fail(b1seed.error);
    check('定位到第 1 块', (await gotoBlock(1)) === 1);
    await waitFor(`__ocrCopyState().hidden === false`, 5000, '块 1 胶囊出现（前置空行槽位）');
    const b1 = await evaluate(`(() => {
      const o = __ocrCopyState();
      const parts = document.getElementById('draftEditor').value.split('\\n');
      return { o, firstBlank: parts[0] === '', subIdx: parts.findIndex((x) => x.startsWith('[字幕]')) };
    })()`);
    check('块 1 胶囊出现在文本首行空行（前置 \\n 槽位）',
      b1.o.block === 1 && b1.o.hidden === false && b1.firstBlank === true && b1.subIdx === 1,
      JSON.stringify(b1).slice(0, 300));
    await evaluate(`(() => {
      const ta = document.getElementById('draftEditor');
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      set.call(ta, ta.value.replace('穆桂英家住', '穆桂英我家住'));
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await sleep(200);
    const seed = await evaluate(`(() => {
      const ta = document.getElementById('draftEditor');
      const parts = ta.value.split('\\n');
      const vi = parts.findIndex((l) => l.startsWith('[语音]') && l.includes('东('));
      if (vi < 0) return { error: '找不到第 2 块语音行（东）' };
      parts[vi] = parts[vi].replace('东(', '洞(');
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      set.call(ta, parts.join('\\n'));
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return { ok: true, voice: parts[vi] };
    })()`);
    if (seed.error) fail(seed.error);
    check('造样本：第 2 块改成同字数错字并保存',
      (await evaluate(`window.__saveAll().then(ok => ok)`)) === true);
    check('定位到第 2 块', await gotoBlock(PILL_BLOCK) === PILL_BLOCK);
    await waitFor(`__ocrCopyState().hidden === false`, 5000, '字幕→语音胶囊出现');
    const pillPos = await evaluate(`(() => {
      const o = __ocrCopyState();
      const g = __gutterState();
      const ta = document.getElementById('draftEditor');
      const parts = ta.value.split('\\n');
      const sub = parts.findIndex((x) => x.startsWith('[字幕]') && x.includes('在山东'));
      /* 行号槽里第 2 块的号画在它 [字幕] 行顶；markTops 会被光标高亮层重写清掉，
       * 这里用号 span 的 top 反推上方空行顶（号顶 - 一行）。 */
      const numTops = Array.from(document.querySelectorAll('#draftGutterInner .draft-gutter-no'))
        .map((n) => parseFloat(n.style.top));
      return {
        o, noGutter: g.noGutter, blank: sub > 0 && parts[sub - 1] === '',
        subTop: numTops[${PILL_BLOCK - 1}], lh: parseFloat(getComputedStyle(ta).lineHeight),
        scroll: ta.scrollTop, padLeft: parseFloat(getComputedStyle(ta).paddingLeft)
      };
    })()`);
    check('胶囊只出现在当前块上方空行（块 2）', pillPos.blank === true && pillPos.o.block === PILL_BLOCK,
      JSON.stringify(pillPos).slice(0, 400));
    const expectTop = (pillPos.subTop - pillPos.lh) + (pillPos.lh - pillPos.o.height) / 2 - pillPos.scroll;
    check('胶囊位置 = 上方空行行内垂直居中 - scrollTop',
      Number.isFinite(pillPos.subTop) && Math.abs(pillPos.o.top - expectTop) <= 1,
      JSON.stringify({ top: pillPos.o.top, expectTop, subTop: pillPos.subTop, lh: pillPos.lh,
        h: pillPos.o.height, scroll: pillPos.scroll }));
    check('胶囊在编辑器左侧（贴文本列起点，约 70x22）',
      Math.abs((pillPos.o.left - pillPos.o.wrapLeft) - pillPos.padLeft) <= 2 &&
      pillPos.o.width >= 60 && pillPos.o.width <= 90 &&
      pillPos.o.height >= 20 && pillPos.o.height <= 24,
      JSON.stringify({ left: pillPos.o.left, wrapLeft: pillPos.o.wrapLeft, padLeft: pillPos.padLeft,
        w: pillPos.o.width, h: pillPos.o.height }));
    check('胶囊文案 = 字幕→语音', pillPos.o.text === '字幕→语音', pillPos.o.text);
    check('胶囊 tooltip 含块号 / 字数 / 起点差',
      /^第 2 块：OCR 3 字 \/ 语音 3 字，起点差 \+440ms；按顺序写入，时间不变$/.test(pillPos.o.title),
      pillPos.o.title);

    /* 字数不等 -> 消失；改回 -> 出现（只改装饰用的 [字幕] 文本，不动 token） */
    const ocrBump = await evaluate(`(() => {
      const ta = document.getElementById('draftEditor');
      const before = ta.value;
      const m = before.match(/^\\[字幕\\] \\[\\d+,\\d+\\]在山东$/m);
      if (!m) return { error: '找不到第 2 块字幕行' };
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      set.call(ta, before.replace(m[0], m[0] + '啊'));
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return { before };
    })()`);
    if (ocrBump.error) fail(ocrBump.error);
    await sleep(200);
    check('改字使 OCR 字数不等：胶囊消失', (await evaluate(`__ocrCopyState().hidden`)) === true);
    await evaluate(`(() => {
      const ta = document.getElementById('draftEditor');
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      set.call(ta, ${JSON.stringify(ocrBump.before)});
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await gotoBlock(PILL_BLOCK);
    await waitFor(`__ocrCopyState().hidden === false`, 5000, '改回字数相等后胶囊恢复');

    /* 点胶囊：只改当前 [语音] 行文本，时间与 [字幕] 行、其他行都不动 */
    const beforeClick = await evaluate(`(() => {
      const ta = document.getElementById('draftEditor');
      return { value: ta.value, sel: [ta.selectionStart, ta.selectionEnd] };
    })()`);
    /* 真实鼠标点击：走 mousedown preventDefault 链路，顺带验证光标/选区不被抢走 */
    const pillPoint = await evaluate(`(() => {
      const r = document.getElementById('ocrCopy').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pillPoint.x, y: pillPoint.y });
    await send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: pillPoint.x, y: pillPoint.y, button: 'left', buttons: 1, clickCount: 1
    });
    await send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: pillPoint.x, y: pillPoint.y, button: 'left', buttons: 0, clickCount: 1
    });
    await waitFor(`__preEditorState().textDirty === true`, 5000, '点击胶囊后文本变脏');
    await sleep(200);
    const afterClick = await evaluate(`(() => {
      const ta = document.getElementById('draftEditor');
      const s = __preEditorState();
      return {
        value: ta.value, sel: [ta.selectionStart, ta.selectionEnd],
        textDirty: s.textDirty, locked: s.locked,
        btnSync: s.btnSyncDisabled, btnEditorSync: s.btnEditorSyncDisabled,
        pillHidden: __ocrCopyState().hidden
      };
    })()`);
    const bLines = beforeClick.value.split('\n');
    const aLines = afterClick.value.split('\n');
    const changed = [];
    for (let i = 0; i < Math.max(bLines.length, aLines.length); i++) {
      if (bLines[i] !== aLines[i]) changed.push(i);
    }
    const tokensOf = (line) => {
      const out = [];
      /* 去掉 [语音] [start,dur] 前缀：否则第一个 token 的字符会连前缀一起吞进来 */
      const body = line.replace(/^[ \t]*\[语音\][ \t]*\[\d+,\d+\]/, '');
      const re = /([^()]*)\((\d+),(\d+)\)/g;
      let m;
      while ((m = re.exec(body))) out.push({ ch: m[1].trim(), s: Number(m[2]), d: Number(m[3]) });
      return out;
    };
    const bt = changed.length === 1 ? tokensOf(bLines[changed[0]]) : [];
    const at = changed.length === 1 ? tokensOf(aLines[changed[0]]) : [];
    check('真实鼠标点击胶囊：光标/选区不被抢走',
      afterClick.sel[0] === beforeClick.sel[0] && afterClick.sel[1] === beforeClick.sel[1],
      JSON.stringify({ before: beforeClick.sel, after: afterClick.sel }));
    check('点胶囊只改当前 [语音] 行，其他行字节不变',
      changed.length === 1 && bLines.length === aLines.length && aLines[changed[0]].startsWith('[语音]'),
      JSON.stringify({ changed, b: bLines.length, a: aLines.length }));
    check('点胶囊后 token 数 / start / dur 与 [字幕] 行都不变',
      changed.length === 1 && bt.length === at.length && bt.length === 3 &&
      bt.every((t, i) => t.s === at[i].s && t.d === at[i].d) &&
      bLines[changed[0] - 1] === aLines[changed[0] - 1],
      JSON.stringify({ bt, at }));
    check('点胶囊后逐字文本 = OCR 汉字序列', changed.length === 1 &&
      at.map((t) => t.ch).join('') === '在山东',
      changed.length === 1 ? at.map((t) => t.ch).join('') : '');
    check('点胶囊后文本变脏 / 波形锁定 / 保存按钮可用',
      afterClick.textDirty === true && afterClick.locked === true &&
      afterClick.btnSync === false && afterClick.btnEditorSync === false,
      JSON.stringify(afterClick).slice(0, 300));
    check('点完后内容已一致：胶囊自动隐藏', afterClick.pillHidden === true);

    /* Ctrl+Z 必须能撤销这次替换（execCommand 路径）。合成 KeyboardEvent 不触发原生撤销，
     * 这里用 CDP 真实按键（Ctrl+Z）走浏览器编辑命令。 */
    await send('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, nativeVirtualKeyCode: 90, modifiers: 2
    });
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'z', code: 'KeyZ', windowsVirtualKeyCode: 90, nativeVirtualKeyCode: 90, modifiers: 2
    });
    await waitFor(`document.getElementById('draftEditor').value === ${JSON.stringify(beforeClick.value)}`,
      5000, 'Ctrl+Z 恢复替换前文本');
    const undone = await evaluate(`(() => ({ s: __preEditorState(), pill: __ocrCopyState() }))()`);
    check('Ctrl+Z 撤销这次替换（execCommand 路径）',
      undone.s.textDirty === false && undone.s.locked === false, JSON.stringify(undone.s));
    await waitFor(`__ocrCopyState().hidden === false`, 5000, '撤销后胶囊恢复');
    check('撤销后内容已不同：胶囊重新出现', (await evaluate(`__ocrCopyState().hidden`)) === false);

    /* 窄编辑器（<380px，行号槽隐藏）：胶囊仍显示且仍贴文本列起点 */
    await evaluate(`document.getElementById('draftWrap').style.maxWidth = '300px'`);
    await waitFor(`__gutterState().noGutter === true`, 5000, '编辑器窄于 380px（行号槽隐藏）');
    await waitFor(`__ocrCopyState().hidden === false`, 5000, '窄编辑器胶囊仍显示');
    const narrow = await evaluate(`(() => {
      const o = __ocrCopyState();
      const ta = document.getElementById('draftEditor');
      return { o, noGutter: __gutterState().noGutter, padLeft: parseFloat(getComputedStyle(ta).paddingLeft) };
    })()`);
    check('窄窗口（编辑器 <380px，行号槽隐藏）胶囊仍可用',
      narrow.noGutter === true && narrow.o.hidden === false &&
      Math.abs((narrow.o.left - narrow.o.wrapLeft) - narrow.padLeft) <= 2,
      JSON.stringify(narrow).slice(0, 400));
    await evaluate(`document.getElementById('draftWrap').style.maxWidth = ''`);
    await sleep(200);

    /* 删掉第 2 块上方的分隔空行：胶囊消失；保存后文本重排，空行与胶囊一起恢复 */
    const delBlank = await evaluate(`(() => {
      const ta = document.getElementById('draftEditor');
      const before = ta.value;
      const m = before.match(/\\n\\n(\\[字幕\\] \\[\\d+,\\d+\\]在山东)/);
      if (!m) return { error: '找不到第 2 块上方空行' };
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      set.call(ta, before.replace(m[0], '\\n' + m[1]));
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return { ok: true };
    })()`);
    if (delBlank.error) fail(delBlank.error);
    await gotoBlock(PILL_BLOCK);
    await sleep(200);
    check('删除分隔空行后胶囊消失', (await evaluate(`__ocrCopyState().hidden`)) === true);
    const healSave = await evaluate(`window.__saveAll().then(ok => ({ ok, s: __preEditorState() }))`);
    check('删空行后保存成功', healSave.ok === true, JSON.stringify(healSave).slice(0, 400));
    await sleep(300);
    const healed = await evaluate(`(() => ({
      s: __preEditorState(),
      v: document.getElementById('draftEditor').value,
      pill: __ocrCopyState()
    }))()`);
    check('保存后空行与胶囊恢复',
      healed.v.startsWith('\n') && healed.v.includes('\n\n[字幕]') &&
      healed.s.textDirty === false && healed.pill.hidden === false,
      JSON.stringify(healed).slice(0, 400));

    /* 胶囊用例把播放头带到了第 2 块（21.96s，已超出 20s 测试音频）：回到第 1 行，
     * 下面的播放用例仍从第一句继续。 */
    await evaluate(`document.querySelector('#lineList .line-item[data-i="0"]').click()`);
    await sleep(400);

    // ---------- 播放 ----------
    /* 不重置 currentTime：载入后应从第一句继续，不能被首帧 timeupdate 拉回 0 */
    await click('#btnPlay');
    await sleep(600);
    const playState = await evaluate(`(() => {
      const p = document.getElementById('player');
      return {
        paused: p.paused,
        t: p.currentTime,
        tMs: Math.round(p.currentTime * 1000),
        timeCur: document.getElementById('timeCur').textContent,
        playhead: __preEditorState().playhead,
        label: document.getElementById('btnPlay').textContent
      };
    })()`);
    check('播放按钮启动播放', playState.paused === false && playState.t > 0.05 && playState.label === '暂停',
      JSON.stringify(playState));
    check('播放从第一句继续（未回到 0）', playState.tMs > 500 && playState.timeCur !== '00:00.0',
      JSON.stringify(playState));
    check('播放中音频与播放头一致', Math.abs(playState.tMs - playState.playhead) <= 750, JSON.stringify(playState));
    await click('#btnPlay');
    await sleep(200);
    check('再次点击暂停', await evaluate(`document.getElementById('player').paused === true`));

    // ---------- 元数据未就绪时的用户 seek ----------
    /* 给 <audio> 换一个带探测参数的 src 让 readyState 归 0，立刻按 ArrowRight：
     * 目标位置应排队到 loadedmetadata 后再生效，而不是留在 0。 */
    const queuedSeek = await evaluate(`(() => {
      const p = document.getElementById('player');
      const before = __preEditorState().playhead;
      const src = p.getAttribute('src');
      p.src = src + (src.indexOf('?') >= 0 ? '&' : '?') + 'seekprobe=1';
      const readyAtSeek = p.readyState;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', bubbles: true, cancelable: true }));
      return { before, readyAtSeek, target: __preEditorState().playhead };
    })()`);
    check('用户 seek 确实发生在元数据就绪前', queuedSeek.readyAtSeek === 0 && queuedSeek.target === queuedSeek.before + 1000,
      JSON.stringify(queuedSeek));
    const queuedAfter = await checkAudioAligned('元数据未就绪的用户 seek 到达后生效');
    check('用户 seek 目标未被清零', Math.abs(queuedAfter.ctMs - queuedSeek.target) <= 250,
      JSON.stringify({ queuedSeek, queuedAfter }));

    // ---------- 上下比例分隔条（12-05） ----------
    /* 舞台行/波形行不再写死高度，改由 #splitter 拖动分配（默认 5:5）。
     * 这里只验证四件事：默认各一半、拖动真的把舞台行拉高且不压破波形行下限、
     * 比例落进 localStorage、双击能回默认。窗口尺寸用 --window-size=1600,900，够跑满 min-height。 */
    const layoutNow = () => evaluate(`(() => {
      const h = (s) => Math.round(document.querySelector(s).getBoundingClientRect().height);
      return {
        stage: h('.stage'), waveRow: h('.wave-row'), wave: h('.wave-wrap'),
        canvas: h('#waveCanvas'),
        sideBottom: Math.round(document.querySelector('.side').getBoundingClientRect().bottom),
        playerBottom: Math.round(document.querySelector('.player-bar').getBoundingClientRect().bottom),
        flex: (getComputedStyle(document.querySelector('.app-main')).getPropertyValue('--stage-flex') || '').trim(),
        saved: window.localStorage.getItem('lyricsAlign.splitRatio')
      };
    })()`);
    const layout0 = await layoutNow();
    check('分隔条默认上下各占一半', Math.abs(layout0.stage - layout0.waveRow) <= 1, JSON.stringify(layout0));
    check('波形画布高度跟随波形区', Math.abs(layout0.canvas - (layout0.wave - 2)) <= 2, JSON.stringify(layout0));
    check('歌词行面板底与播放条底齐平', layout0.sideBottom === layout0.playerBottom, JSON.stringify(layout0));

    /* 真鼠标往下拖 140px（Input.dispatchMouseEvent 才有 user activation；指针事件靠 pointerdown 接） */
    const spBox = await evaluate(`(() => {
      const r = document.querySelector('#splitter').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: spBox.x, y: spBox.y, button: 'none', clickCount: 0 });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: spBox.x, y: spBox.y, button: 'left', clickCount: 1 });
    for (let dy = 20; dy <= 140; dy += 20) {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: spBox.x, y: spBox.y + dy, button: 'left', buttons: 1 });
    }
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: spBox.x, y: spBox.y + 140, button: 'left', clickCount: 1 });
    await sleep(300);
    const layout1 = await layoutNow();
    check('拖分隔条下移后舞台行变高', layout1.stage > layout0.stage + 40, JSON.stringify({ before: layout0, after: layout1 }));
    check('拖动不会把波形行压到下限之下', layout1.waveRow >= 280, JSON.stringify(layout1));
    check('拖动结果写入 localStorage', Number(layout1.saved) > Number(layout0.flex), JSON.stringify(layout1));
    check('拖动后窄波形画布同步变矮', layout1.canvas < layout0.canvas, JSON.stringify({ before: layout0, after: layout1 }));

    await evaluate(`document.querySelector('#splitter').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
    await sleep(300);
    const layout2 = await layoutNow();
    check('双击分隔条恢复上下各一半', Math.abs(layout2.stage - layout2.waveRow) <= 1, JSON.stringify(layout2));
    check('双击后默认比例已写回', Math.abs(Number(layout2.saved) - 0.5) < 1e-6, JSON.stringify(layout2));

    // 鼠标点一下就该聚焦（否则 tooltip 里的“聚焦后 ↑↓ 微调”鼠标用户用不到）
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: spBox.x, y: spBox.y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: spBox.x, y: spBox.y, button: 'left', clickCount: 1 });
    await sleep(150);
    check('点击分隔条后获得焦点', await evaluate(`document.activeElement && document.activeElement.id === 'splitter'`));

    /* 键盘路径：↑↓ 只改比例，不能被 keyboard.js 抢去切行/seek
     * （keyboard.js 在 document 上监听 ↑↓ 且不查 defaultPrevented，splitter 必须 stopPropagation） */
    const kbBefore = await evaluate(`(() => { const s = __preEditorState(); return { line: s.curLine, playhead: s.playhead, flex: Number(getComputedStyle(document.querySelector('.app-main')).getPropertyValue('--stage-flex')) }; })()`);
    await evaluate(`(() => { document.querySelector('#splitter').focus(); document.querySelector('#splitter').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', code: 'ArrowDown', bubbles: true, cancelable: true })); })()`);
    await sleep(250);
    const kbAfter = await evaluate(`(() => { const s = __preEditorState(); return { line: s.curLine, playhead: s.playhead, flex: Number(getComputedStyle(document.querySelector('.app-main')).getPropertyValue('--stage-flex')), saved: Number(localStorage.getItem('lyricsAlign.splitRatio')) }; })()`);
    check('分隔条上按 ↓ 改比例', kbAfter.flex > kbBefore.flex + 0.01, JSON.stringify({ before: kbBefore, after: kbAfter }));
    check('分隔条上按 ↓ 不顺带切行/seek', kbAfter.line === kbBefore.line && kbAfter.playhead === kbBefore.playhead && Math.abs(kbAfter.saved - kbAfter.flex) < 1e-6, JSON.stringify({ before: kbBefore, after: kbAfter }));

    /* 极矮窗口：两行 min-height（180+280）加起来放不下时
     * (a) 拖动不能把已存的比例默默重置成 0.5；(b) 播放条要能滚动到达，不能被裁在视口外。 */
    await evaluate(`localStorage.setItem('lyricsAlign.splitRatio', '0.85')`);
    await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 520, deviceScaleFactor: 1, mobile: false });
    await sleep(400);
    const tiny0 = await layoutNow();
    const tinyBox = await evaluate(`(() => {
      const r = document.querySelector('#splitter').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: tinyBox.x, y: tinyBox.y, button: 'none', clickCount: 0 });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: tinyBox.x, y: tinyBox.y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: tinyBox.x, y: tinyBox.y - 60, button: 'left', buttons: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: tinyBox.x, y: tinyBox.y - 60, button: 'left', clickCount: 1 });
    await sleep(250);
    check('极矮窗口下波形行不破 min-height', tiny0.waveRow >= 280, JSON.stringify(tiny0));
    check('矮到放不下时拖动不覆盖已存比例', Math.abs(Number(tiny0.saved) - 0.85) < 1e-6, JSON.stringify(tiny0));
    const reach = await evaluate(`(() => {
      const btn = document.getElementById('btnPlay');
      btn.scrollIntoView({ block: 'end' });
      const r = btn.getBoundingClientRect();
      const out = { top: Math.round(r.top), bottom: Math.round(r.bottom), vh: innerHeight, overflowY: getComputedStyle(document.body).overflowY };
      window.scrollTo(0, 0);
      return out;
    })()`);
    check('极矮窗口下播放按钮可滚动到达', reach.top >= 0 && reach.bottom <= reach.vh, JSON.stringify(reach));

    await send('Emulation.clearDeviceMetricsOverride');
    await sleep(300);
    /* ↑↓ 调过的 0.52 还在内存里（localStorage 是下次启动才读），所以先双击回默认再量 */
    await evaluate(`(() => {
      document.querySelector('#splitter').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      localStorage.setItem('lyricsAlign.splitRatio', '0.5');
    })()`);
    await sleep(250);
    const restored = await layoutNow();
    check('清掉视口覆盖后回到上下各一半', Math.abs(restored.stage - restored.waveRow) <= 1, JSON.stringify(restored));

    // ---------- 错误 ----------
    check('无页面脚本错误', pageErrors.length === 0, pageErrors.join(' | ').slice(0, 600));

    const failed = checks.filter((c) => !c.ok);
    console.log(`\n结果：${checks.length - failed.length} 项通过，${failed.length} 项失败`);
    if (failed.length) {
      for (const c of failed) console.log(`  失败：${c.name}  ${c.detail}`);
      if (pageErrors.length) console.log(`  页面错误：${pageErrors.join(' | ').slice(0, 1200)}`);
      process.exitCode = 1;
    }
  } catch (e) {
    console.error('\n[SMOKE ERROR]', e && e.stack ? e.stack : e);
    if (checks.some((c) => !c.ok)) {
      for (const c of checks.filter((c) => !c.ok)) console.log(`  失败：${c.name}  ${c.detail}`);
    }
    if (pageErrors.length) console.error('[页面错误] ' + pageErrors.join(' | ').slice(0, 1200));
    process.exitCode = 1;
  } finally {
    await cleanup();
  }
}

main().catch((e) => {
  console.error('\n[SMOKE ERROR]', e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
