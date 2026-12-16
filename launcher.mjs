import { spawn, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import process from 'node:process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
export const API_VERSION = 8;
export const UI_VERSION = 10;
export function workspaceId(directory = root) {
  const location = path.resolve(directory).replaceAll('\\', '/');
  return createHash('sha256').update(process.platform === 'win32' ? location.toLowerCase() : location).digest('hex');
}
export function preferredPorts(first, count, preferred) {
  const ports = Array.from({ length: count }, (_, i) => first + i);
  return ports.includes(preferred) ? [preferred, ...ports.filter((port) => port !== preferred)] : ports;
}
export function probe(port, route = '/') {
  return new Promise((resolve) => {
    const request = http.get({ host: '127.0.0.1', port, path: route, timeout: 800 }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; if (body.length > 100000) request.destroy(); });
      response.on('error', () => resolve(null));
      response.on('end', () => {
        if (response.statusCode !== 200) return resolve(null);
        try { resolve(JSON.parse(body)); } catch { resolve(null); }
      });
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve(null));
  });
}
export function portFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}
export const compatibleBackend = (health, id, version) => !!health && health.api_version >= API_VERSION && Array.isArray(health.model_ids) && Array.isArray(health.models) && (!id || health.workspace_id === id) && (!version || health.version === version);
export const compatibleFrontend = (info, apiUrl, id) => info?.app === 'kiko' && info.uiVersion === UI_VERSION && info.apiUrl === apiUrl && (!id || info.workspaceId === id);
export async function choosePort(ports, route, compatible) {
  const results = await Promise.all(ports.map((port) => probe(port, route)));
  const index = results.findIndex((result) => compatible(result));
  if (index >= 0) return { port: ports[index], reuse: true };
  for (const port of ports) if (await portFree(port)) return { port, reuse: false };
  throw new Error(`没有可用的本地端口（${ports[0]}–${ports.at(-1)}）。请关闭不用的服务后重试。`);
}
async function waitReady(port, route, compatible, child, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (compatible(await probe(port, route))) return;
    if (child.exitCode !== null) throw new Error(`服务启动失败（退出码 ${child.exitCode}）。请检查上方日志。`);
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  throw new Error(`等待本地服务 ${port} 超时，请检查日志后重试。`);
}
export async function startServices({ onOutput, log = console.log } = {}) {
  process.env.KIKO_MODEL_DIR ||= path.join(root, '.cache', 'kiko-whisper');
  process.env.HF_HOME ||= path.join(root, '.cache', 'huggingface');
  process.env.PYTHONUTF8 ||= '1';
  const python = process.env.KIKO_PYTHON || path.join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  const id = workspaceId();
  const version = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).version;
  const stateFile = path.join(root, '.cache', 'startup.json');
  let previous = {};
  try { previous = JSON.parse(await readFile(stateFile, 'utf8')); } catch { /* First launch. */ }
  const children = [];
  const start = (command, args, extraEnv = {}) => {
    const child = spawn(command, args, { cwd: root, stdio: onOutput ? ['inherit', 'pipe', 'pipe'] : 'inherit', windowsHide: true, env: { ...process.env, ...extraEnv } });
    if (onOutput) { child.stdout.on('data', (chunk) => onOutput(chunk, false)); child.stderr.on('data', (chunk) => onOutput(chunk, true)); }
    child.on('error', (error) => console.error(`启动失败：${error.message}`));
    children.push(child); return child;
  };
  let stopping;
  const shutdown = () => stopping ||= Promise.all(children.filter((child) => child.pid && child.exitCode === null && !child.killed).map((child) => new Promise((resolve) => {
    if (process.platform !== 'win32') { child.kill(); resolve(); return; }
    const task = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    task.once('error', () => { child.kill(); resolve(); }); task.once('exit', resolve);
  })));
  const stop = () => { shutdown().finally(() => process.exit(0)); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop); process.once('SIGHUP', stop);
  try {
    const backend = await choosePort(preferredPorts(8787, 9, previous.backendPort), '/health', (info) => compatibleBackend(info, id, version));
    const apiUrl = `http://127.0.0.1:${backend.port}`;
    if (backend.reuse) log(`复用本目录的识别服务 ${apiUrl}（API ${API_VERSION}+）`);
    else {
      if (!existsSync(python)) throw new Error('项目 Python 环境不存在。请先运行 python scripts/setup.py（需要 uv），再运行 npm start。');
      try { execFileSync(python, ['-c', 'import faster_whisper, fastapi, uvicorn, psutil'], { stdio: 'ignore', windowsHide: true }); }
      catch { throw new Error('项目 Python 环境缺少依赖。请重新运行 python scripts/setup.py；启动器不会修改系统 Python。'); }
      const child = start(python, ['-m', 'uvicorn', 'backend.server:app', '--host', '127.0.0.1', '--port', String(backend.port)]);
      await waitReady(backend.port, '/health', (info) => compatibleBackend(info, id, version), child);
    }
    const frontend = await choosePort(preferredPorts(5173, 10, previous.frontendPort), '/__kiko', (info) => compatibleFrontend(info, apiUrl, id));
    if (!frontend.reuse) {
      const child = start(process.execPath, [path.join(root, 'node_modules', 'vite', 'bin', 'vite.js'), '--configLoader', 'native', '--host', '127.0.0.1', '--port', String(frontend.port), '--strictPort'], { VITE_KIKO_API_URL: apiUrl });
      await waitReady(frontend.port, '/__kiko', (info) => compatibleFrontend(info, apiUrl, id), child, 15000);
    }
    const state = { backendPort: backend.port, frontendPort: frontend.port, workspaceId: id, version };
    await mkdir(path.dirname(stateFile), { recursive: true });
    await writeFile(stateFile, JSON.stringify(state, null, 2));
    log(`\nKiko 已就绪：http://127.0.0.1:${frontend.port}\n识别服务：${apiUrl}\n保留此窗口，关闭窗口或按 Ctrl+C 停止本次启动的服务。`);
    return { ...state, shutdown };
  } catch (error) { await shutdown(); throw error; }
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  startServices().catch((error) => { console.error(`Kiko 启动失败：${error.message}`); process.exitCode = 1; });
}
