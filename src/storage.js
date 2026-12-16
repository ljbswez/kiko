export class SaveQueue {
  constructor(write, status = () => {}, delay = 500) { this.write = write; this.status = status; this.delay = delay; }
  pending = null;
  running = null;
  timer = null;
  schedule(project) {
    this.pending = structuredClone(project);
    this.status('pending');
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush().catch(() => {}), this.delay);
  }
  flush() {
    clearTimeout(this.timer);
    if (this.running) return this.running;
    this.running = (async () => {
      while (this.pending) {
        const project = this.pending;
        this.pending = null;
        this.status('saving');
        try {
          await this.write(project);
          if (!this.pending) this.status('saved', project);
        } catch (error) {
          this.pending ||= project;
          this.status('error', error);
          throw error;
        }
      }
    })().finally(() => { this.running = null; });
    return this.running;
  }
}
let database;
function open() {
  if (database) return database;
  database = new Promise((resolve, reject) => {
    const request = indexedDB.open('kiko-workspace', 1);
    request.onupgradeneeded = () => {
      for (const name of ['projects', 'summaries', 'meta']) request.result.createObjectStore(name, { keyPath: 'id' });
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => { request.result.close(); database = null; };
      resolve(request.result);
    };
    request.onerror = () => { database = null; reject(request.error); };
    request.onblocked = () => { database = null; reject(new Error('请关闭其他 Kiko 页面后重试本地保存。')); };
  });
  return database;
}
async function read(store, key) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(store);
    const request = key === undefined ? transaction.objectStore(store).getAll() : transaction.objectStore(store).get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
export async function saveProject(project, active = true) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(['projects', 'summaries', 'meta'], 'readwrite');
    transaction.objectStore('projects').put(project);
    transaction.objectStore('summaries').put({ id: project.id, name: project.name, updatedAt: project.updatedAt,
      count: project.lines.length, audioName: project.audioMeta?.name || '' });
    if (active) transaction.objectStore('meta').put({ id: 'active', value: project.id });
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error || new Error('本地保存中断。'));
  });
}
export const getProject = (id) => read('projects', id);
export const listProjects = async () => (await read('summaries')).sort((a, b) => b.updatedAt - a.updatedAt);
export const getActiveProject = async () => (await read('meta', 'active'))?.value;
export async function setActiveProject(id) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('meta', 'readwrite');
    transaction.objectStore('meta').put({ id: 'active', value: id });
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
  });
}
