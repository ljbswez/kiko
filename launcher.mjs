import { spawn, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import process from 'node:process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
export const API_VERSION = 4;
export const UI_VERSION = 2;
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
export const compatibleBackend = (health) => !!health && health.api_version >= API_VERSION && Array.isArray(health.model_ids) && Array.isArray(health.models);
export const compatibleFrontend = (info, apiUrl) => info?.app === 'kiko' && info.uiVersion === UI_VERSION && info.apiUrl === apiUrl;
export async function choosePort(ports, route, compatible) {
  const results = await Promise.all(ports.map((port) => probe(port, route)));
  const index = results.findIndex(compatible);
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
export async function startServices() {
  process.env.KIKO_MODEL_DIR ||= path.join(root, '.cache', 'kiko-whisper');
  process.env.HF_HOME ||= path.join(root, '.cache', 'huggingface');
  process.env.PYTHONUTF8 ||= '1';
  const python = process.env.KIKO_PYTHON || path.join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  const children = [];
  const start = (command, args, extraEnv = {}) => {
    const child = spawn(command, args, { cwd: root, stdio: 'inherit', windowsHide: true, env: { ...process.env, ...extraEnv } });
    child.on('error', (error) => console.error(`启动失败：${error.message}`));
    children.push(child); return child;
  };
  const shutdown = () => { for (const child of children) child.kill(); };
  process.once('SIGINT', () => { shutdown(); process.exit(0); });
  process.once('SIGTERM', () => { shutdown(); process.exit(0); });
  try {
    const backend = await choosePort(Array.from({ length: 9 }, (_, i) => 8787 + i), '/health', compatibleBackend);
    const apiUrl = `http://127.0.0.1:${backend.port}`;
    if (backend.reuse) console.log(`复用识别服务 ${apiUrl}（API ${API_VERSION}+）`);
    else {
      if (!existsSync(python)) throw new Error('项目 Python 环境不存在。请先运行 python scripts/setup.py（需要 uv），再运行 npm start。');
      try { execFileSync(python, ['-c', 'import faster_whisper, fastapi, uvicorn, psutil'], { stdio: 'ignore', windowsHide: true }); }
      catch { throw new Error('项目 Python 环境缺少依赖。请重新运行 python scripts/setup.py；启动器不会修改系统 Python。'); }
      const child = start(python, ['-m', 'uvicorn', 'backend.server:app', '--host', '127.0.0.1', '--port', String(backend.port)]);
      await waitReady(backend.port, '/health', compatibleBackend, child);
    }
    const frontend = await choosePort(Array.from({ length: 10 }, (_, i) => 5173 + i), '/__kiko', (info) => compatibleFrontend(info, apiUrl));
    if (!frontend.reuse) {
      const child = start(process.execPath, [path.join(root, 'node_modules', 'vite', 'bin', 'vite.js'), '--configLoader', 'native', '--host', '127.0.0.1', '--port', String(frontend.port), '--strictPort'], { VITE_KIKO_API_URL: apiUrl });
      await waitReady(frontend.port, '/__kiko', (info) => compatibleFrontend(info, apiUrl), child, 15000);
    }
    console.log(`\nKiko 已就绪：http://127.0.0.1:${frontend.port}\n识别服务：${apiUrl}\n保持使用此地址可恢复同一浏览器中的本地项目。Ctrl+C 仅停止本次启动的服务。`);
    return { backendPort: backend.port, frontendPort: frontend.port, shutdown };
  } catch (error) { shutdown(); throw error; }
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  startServices().catch((error) => { console.error(`Kiko 启动失败：${error.message}`); process.exitCode = 1; });
}
