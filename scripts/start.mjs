// Source edition: prepare project-local runtimes once, then open the workspace.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import { mkdir, open, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compatibleBackend, compatibleFrontend, probe, startServices, workspaceId } from '../launcher.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PYTHON_VERSION = '3.12.13';
const UV_VERSION = '0.10.9';
const preparingChildren = new Set();
export const supportedNode = (version) => {
  const [major, minor] = version.replace(/^v/, '').split('.').map(Number);
  return major > 22 || (major === 22 && minor >= 12);
};
export const fingerprint = (bytes) => createHash('sha256').update(bytes).digest('hex');

export async function acquireLock(directory) {
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, 'start.lock');
  const token = randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(file, 'wx');
      try { await handle.writeFile(JSON.stringify({ pid: process.pid, token })); }
      finally { await handle.close(); }
      return () => {
        try { if (JSON.parse(readFileSync(file, 'utf8')).token === token) unlinkSync(file); } catch { /* Already released. */ }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let owner;
      try { owner = JSON.parse(await readFile(file, 'utf8')); }
      catch { if (Date.now() - (await stat(file)).mtimeMs < 10000) return null; }
      if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) {
        try { process.kill(owner.pid, 0); return null; }
        catch (error) { if (error.code !== 'ESRCH') return null; }
      }
      await unlink(file).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    }
  }
  return null;
}

function run(command, args, { env, logFile, quiet = false, cwd = root } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, windowsHide: true, stdio: ['inherit', 'pipe', 'pipe'] });
    preparingChildren.add(child);
    let stdout = '';
    const output = (chunk, stderr) => {
      if (!stderr) stdout += chunk.toString('utf8');
      if (logFile) appendFileSync(logFile, chunk);
      if (!quiet) (stderr ? process.stderr : process.stdout).write(chunk);
    };
    child.stdout.on('data', (chunk) => output(chunk, false));
    child.stderr.on('data', (chunk) => output(chunk, true));
    child.once('error', (error) => { preparingChildren.delete(child); reject(error); });
    child.once('exit', (code, signal) => { preparingChildren.delete(child); code === 0 ? resolve(stdout.trim()) : reject(new Error(`${path.basename(command)} 执行失败（${signal || code}），请查看启动日志。`)); });
  });
}

async function uvExecutable(env, log, logFile) {
  const bundled = path.join(root, '.cache', 'tools', 'uv', 'uv.exe');
  const candidates = [process.env.KIKO_UV, bundled, 'uv', path.join(process.env.USERPROFILE || '', '.local', 'bin', 'uv.exe')].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const version = await run(candidate, ['--version'], { env, logFile, quiet: true });
      const match = /^uv (\d+)\.(\d+)\.(\d+)/.exec(version);
      if (match && (Number(match[1]) > 0 || Number(match[2]) > 10 || (Number(match[2]) === 10 && Number(match[3]) >= 9))) return candidate;
    } catch { /* Try next. */ }
  }
  if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch)) throw new Error('请先安装 uv：https://docs.astral.sh/uv/getting-started/installation/');
  log('未检测到 uv，正在从官方发行地址准备项目专用工具…');
  const architecture = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  const name = `uv-${architecture}-pc-windows-msvc.zip`;
  const url = `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${name}`;
  const checksum = await fetch(`${url}.sha256`, { signal: AbortSignal.timeout(60000) });
  if (!checksum.ok) throw new Error(`uv 校验文件下载失败（HTTP ${checksum.status}），请检查网络后重新双击启动。`);
  const expected = (await checksum.text()).trim().split(/\s+/)[0];
  if (!/^[a-f0-9]{64}$/i.test(expected)) throw new Error('uv 校验文件格式异常，已停止安装。');
  const response = await fetch(url, { signal: AbortSignal.timeout(180000) });
  if (!response.ok) throw new Error(`uv 下载失败（HTTP ${response.status}），请检查网络后重试。`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (fingerprint(bytes) !== expected.toLowerCase()) throw new Error('uv 文件校验失败，已停止安装，请重试。');
  await mkdir(path.dirname(bundled), { recursive: true });
  const archive = path.join(root, '.cache', 'tools', name);
  await writeFile(archive, bytes);
  await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Expand-Archive -LiteralPath $env:KIKO_UV_ARCHIVE -DestinationPath $env:KIKO_UV_TOOLS -Force'], {
    env: { ...env, KIKO_UV_ARCHIVE: archive, KIKO_UV_TOOLS: path.dirname(bundled) }, logFile,
  });
  if (!existsSync(bundled)) throw new Error('uv 解压后缺少程序文件，请重新启动。');
  await run(bundled, ['--version'], { env, logFile, quiet: true });
  return bundled;
}

const dependencyCheck = `import importlib.metadata as m,sys
from pathlib import Path
assert sys.version_info[:2] == (3,12)
for raw in Path(sys.argv[1]).read_text(encoding='utf-8').splitlines():
 if not raw.strip() or raw.startswith('#'): continue
 name,version=raw.split('==',1)
 assert m.version(name)==version,(name,m.version(name),version)
`;
async function dependenciesReady(python, lock, options) {
  if (!existsSync(python)) return false;
  try { await run(python, ['-I', '-c', dependencyCheck, lock], { ...options, quiet: true }); return true; }
  catch { return false; }
}

export async function runningWorkspace(directory = root) {
  try {
    const state = JSON.parse(await readFile(path.join(directory, '.cache', 'startup.json'), 'utf8'));
    const version = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8')).version;
    const id = workspaceId(directory);
    if (state.workspaceId !== id || state.version !== version || !Number.isInteger(state.backendPort) || state.backendPort < 8787 || state.backendPort > 8795 || !Number.isInteger(state.frontendPort) || state.frontendPort < 5173 || state.frontendPort > 5182) return null;
    const apiUrl = `http://127.0.0.1:${state.backendPort}`;
    const [backend, frontend] = await Promise.all([probe(state.backendPort, '/health'), probe(state.frontendPort, '/__kiko')]);
    return compatibleBackend(backend, id, version) && compatibleFrontend(frontend, apiUrl, id) ? state : null;
  } catch { return null; }
}

function openBrowser(port, log) {
  const url = `http://127.0.0.1:${port}`;
  const [command, args] = process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => log(`浏览器未能自动打开，请手动访问 ${url}`));
  child.unref();
}

export async function start({ browser = true } = {}) {
  if (!supportedNode(process.versions.node)) throw new Error('需要 Node.js 22.12 或更新版本，请从 https://nodejs.org/ 安装 LTS 版。');
  const cache = path.join(root, '.cache');
  await mkdir(cache, { recursive: true });
  const logFile = path.join(cache, 'startup.log');
  try { if ((await stat(logFile)).size > 2 * 1024 * 1024) await writeFile(logFile, ''); } catch { /* First launch. */ }
  const log = (message) => { console.log(message); appendFileSync(logFile, `${new Date().toISOString()} ${message}\n`); };
  log('\nKiko · 一键启动');
  log(`启动日志：${logFile}`);
  const running = await runningWorkspace();
  if (running) { log(`本目录的 Kiko 已在运行：http://127.0.0.1:${running.frontendPort}`); if (browser) openBrowser(running.frontendPort, log); return running; }
  const release = await acquireLock(cache);
  if (!release) { log('另一个启动窗口正在准备此项目，请等待该窗口完成。'); return null; }
  process.once('exit', release);
  const cancel = () => {
    Promise.all([...preparingChildren].filter((child) => child.pid && child.exitCode === null).map((child) => new Promise((resolve) => {
      if (process.platform !== 'win32') { child.kill(); resolve(); return; }
      const task = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      task.once('error', resolve); task.once('exit', resolve);
    }))).finally(() => { release(); process.exit(130); });
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.once(signal, cancel);
  const readyToServe = () => { for (const signal of signals) process.removeListener(signal, cancel); };
  const env = { ...process.env, PYTHONUTF8: '1', PYTHONNOUSERSITE: '1', UV_CACHE_DIR: path.join(cache, 'uv'), UV_PYTHON_INSTALL_DIR: path.join(cache, 'python'), UV_PYTHON_BIN_DIR: path.join(cache, 'tools', 'python-bin') };
  for (const key of Object.keys(env)) if (['pythonhome', 'pythonpath'].includes(key.toLowerCase())) delete env[key];
  const options = { env, logFile };
  try {
    log('[1/4] 检查前端依赖…');
    const npmLock = fingerprint(await readFile(path.join(root, 'package-lock.json')));
    const markerFile = path.join(cache, 'start-deps.json');
    let marker = {};
    try { marker = JSON.parse(await readFile(markerFile, 'utf8')); } catch { /* First launch. */ }
    if (!existsSync(path.join(root, 'node_modules', 'vite', 'bin', 'vite.js')) || marker.frontend !== npmLock || marker.nodeMajor !== process.versions.node.split('.')[0]) {
      log('首次启动或依赖有更新，正在安装前端依赖…');
      // npm.cmd requires cmd.exe; use Node's npm CLI directly to avoid shell quoting.
      const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
      if (!existsSync(npmCli)) throw new Error('Node 安装缺少 npm，请重新安装 Node.js LTS（包含 npm）。');
      await run(process.execPath, [npmCli, 'ci'], options);
      marker = { frontend: npmLock, nodeMajor: process.versions.node.split('.')[0] };
      await writeFile(markerFile, JSON.stringify(marker));
    }
    log('[2/4] 检查 Python 与识别环境…');
    const python = process.env.KIKO_PYTHON || path.join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    const asr = process.env.KIKO_ASR_PYTHON || path.join(cache, 'asr-venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
    const [baseReady, asrReady] = await Promise.all([
      dependenciesReady(python, path.join(root, 'backend', 'requirements.lock'), options),
      dependenciesReady(asr, path.join(root, 'backend', 'requirements-asr.lock'), options),
    ]);
    if (!baseReady && process.env.KIKO_PYTHON) throw new Error('KIKO_PYTHON 指定的自定义环境缺少依赖。请修复该环境，或取消此设置后重新启动。');
    if (!asrReady && process.env.KIKO_ASR_PYTHON) throw new Error('KIKO_ASR_PYTHON 指定的自定义环境缺少依赖。请修复该环境，或取消此设置后重新启动。');
    if (!baseReady || !asrReady) {
      log('首次准备全部 CPU 引擎，可能需要几分钟；模型权重仍在选择使用时下载。');
      const uv = await uvExecutable(env, log, logFile);
      if (path.isAbsolute(uv)) {
        const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') || 'PATH';
        env[pathKey] = `${path.dirname(uv)}${path.delimiter}${env[pathKey] || ''}`;
      }
      await run(uv, ['python', 'install', PYTHON_VERSION, '--no-bin', '--no-registry'], options);
      const managed = await run(uv, ['python', 'find', '--managed-python', '--no-python-downloads', PYTHON_VERSION], { ...options, quiet: true });
      if (!baseReady) await run(managed, [path.join(root, 'scripts', 'setup.py')], options);
      if (!asrReady) await run(managed, [path.join(root, 'backend', 'setup_asr.py')], options);
    }
    // Regenerate an absent/stale worker marker without reinstalling packages.
    let workerMarker = {};
    try { workerMarker = JSON.parse(await readFile(path.join(cache, 'asr-runtime.json'), 'utf8')); } catch { /* Probe below. */ }
    if (!workerMarker.ok || path.resolve(workerMarker.python || '') !== path.resolve(asr)) await run(python, [path.join(root, 'backend', 'setup_asr.py'), '--check-only'], options);
    for (const key of Object.keys(process.env)) if (['pythonhome', 'pythonpath'].includes(key.toLowerCase())) delete process.env[key];
    Object.assign(process.env, env);
    log('[3/4] 启动本目录的服务…');
    readyToServe();
    const services = await startServices({ log, onOutput: (chunk, stderr) => {
      appendFileSync(logFile, chunk); (stderr ? process.stderr : process.stdout).write(chunk);
    } });
    log('[4/4] 工作台已就绪。保留此窗口；首次识别时可在页面选择并下载模型。');
    if (browser) openBrowser(services.frontendPort, log);
    return services;
  } catch (error) { readyToServe(); release(); log(`启动失败：${error.message}`); throw error; }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  start({ browser: !process.argv.includes('--no-browser') }).catch((error) => {
    console.error(`\nKiko 启动失败：${error.message}\n请查看 .cache/startup.log；修复后重新双击“启动 Kiko.cmd”。`);
    process.exitCode = 1;
  });
}
