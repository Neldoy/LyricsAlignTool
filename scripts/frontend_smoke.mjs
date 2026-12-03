// LyricsAlignTool 前端冒烟回归（无第三方依赖，Node 22+）。
//
// 用法:
//   node scripts/frontend_smoke.mjs [--repo <path>] [--chrome <path>] [--keep] [--verbose]
//
// 做什么:
//   用 ffmpeg 生成 20s / 640x360 / 4 条音轨的测试视频（缓存在系统临时目录），
//   起一个空数据目录的临时后端和无头 Chrome，通过 CDP 走完整流程：
//   启动页导入 -> 进入工程 -> 三向联动 -> 文本编辑/保存/导出 QRC -> 快捷键 -> 切轨
//   -> 返回首页/重进 -> 刷新 #/p/<id> -> 播放/暂停，共 54 项断言。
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
    const blockCount = (st.value.match(/^\[字幕\]/gm) || []).length;
    check('工程行数 > 0', st.lines > 0, String(st.lines));
    check('文本框块数 = 模型行数', blockCount === st.lines, `${blockCount} vs ${st.lines}`);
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
    check('编辑后角标 = 有修改', dirtyUi.state === '有修改', JSON.stringify(dirtyUi));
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
