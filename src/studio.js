import { clipWav, clipCandidate, sameTarget } from './audio.js';
import { parseGlossary, formatTime, exportCaptions, importCaptions, newProject } from './editor.js';
import { subtitleStyle } from './formats.js';
import { isVideo, suggestTerms, recommendModel, runQueue, transcript, transcribeMedia } from './production.js';

export const studioMenu = `
  <button data-studio="models">模型中心</button>
  <button data-studio="terms">术语管理</button>
  <button data-studio="batch">批量处理</button>`;

export const studioMarkup = `
<dialog id="studio" aria-labelledby="studio-title">
  <header><h2 id="studio-title"></h2><button class="ghost" data-studio="close">关闭</button></header>
  <section id="models-page">
    <div id="hardware" class="device-info"></div>
    <div class="studio-row"><span id="model-advice"></span><button data-studio="recommend" class="primary">采用推荐</button></div>
    <h3>翻译模型</h3><div id="translation-list"></div>
    <h3>语音识别模型</h3><div id="model-slot"></div>
  </section>
  <section id="terms-page">
    <p>从原文提取重复词。点击候选词，填写译法后加入本项目的 Sakura 术语表。</p>
    <div class="studio-row" id="term-list"></div>
    <div class="studio-row"><input id="term-source" aria-label="术语原文" placeholder="原文" maxlength="100"><input id="term-target" aria-label="术语译文" placeholder="译文" maxlength="100"><button class="ghost" data-studio="add-term">加入术语表</button></div>
    <textarea id="term-editor" aria-label="项目术语表" rows="7" maxlength="12000" placeholder="日文=中文 #备注"></textarea>
    <div class="studio-row"><button data-studio="save-terms" class="primary">保存并检查</button><button data-studio="load-terms" class="ghost">导入 TXT</button><button data-studio="export-terms" class="ghost">导出 TXT</button></div>
    <input type="file" id="term-file" hidden accept=".txt">
    <div id="term-audit"></div>
  </section>
  <section id="batch-page">
    <p>按顺序转写音视频或转换已有字幕。每份结果单独保存到最近项目，可下载原文字幕。关闭面板后任务继续。</p>
    <div class="studio-row">
      <input id="batch-files" multiple hidden type="file" accept="audio/*,video/*,.mkv,.ass,.srt,.vtt,.lrc">
      <button data-studio="choose-files" class="ghost">选择多个文件</button>
      <select id="batch-format" aria-label="批量输出格式"><option value="srt">SRT</option><option value="ass">ASS</option><option value="vtt">VTT</option><option value="lrc">LRC</option><option value="txt">TXT</option></select>
      <button class="primary" data-studio="start-batch">开始 / 重试</button><button data-studio="stop" class="ghost" hidden>停止队列</button>
    </div>
    <p id="batch-info" role="status"></p><div id="batch-list"></div>
  </section>
  <section id="compare-page">
    <p id="compare-source"></p>
    <div class="studio-row"><select id="model-a" aria-label="对比模型 A"></select><select id="model-b" aria-label="对比模型 B"></select>
      <button data-studio="compare-run" class="primary">对比本句</button><button data-studio="stop" class="ghost" hidden>停止等待</button></div>
    <p>只使用已就绪的本地模型。两个模型依次处理相同的选句范围，选择候选后可在波形下方确认采用。</p>
    <div id="compare-list" aria-live="polite"></div>
  </section>
  <p id="studio-message" role="status"></p>
</dialog>`;

export const videoMarkup = `
  <details id="preview">
    <summary>视频预览与字幕样式</summary>
    <div class="preview-stage">
      <video id="picture" playsinline preload="metadata" aria-label="视频预览"></video>
      <div id="overlay"></div>
    </div>
    <div class="studio-row caption-tools">
      <label>字号 <input id="captionSize" type="range" min="20" max="96" step="1"><output id="size-label"></output></label>
      <label>颜色 <input id="captionColor" type="color"></label>
      <label>位置 <select id="captionPosition"><option value="bottom">下方</option><option value="middle">中间</option><option value="top">上方</option></select></label>
      <label><input id="captionOutline" type="checkbox"> 描边</label>
      <span>与下方播放器同步 · 样式用于 ASS / VTT</span>
    </div>
  </details>`;

export function createStudio({ $, state, apiUrl, escape, selected, changed, renderModels, download, attachAudio,
  saveBatch, refreshRecent, selectLine, prepareTranslationModel, notify, clipUi }) {
  const modal = $('#studio');
  const picture = $('#picture');
  const titles = { batch: '批量处理', models: '模型管理中心', terms: '智能术语管理', compare: '多模型对比' };
  const busy = () => !!(state.job || state.translationJob || state.processing || state.importing);
  let entries = [], comparison, advice;
  const button = (mode, text, disabled = false) => `<button class="ghost" data-studio="${mode}" ${disabled ? 'disabled' : ''}>${escape(text)}</button>`;
  const message = (text) => { $('#studio-message').textContent = text; };
  const setMarkup = (element, html) => { if (element.innerHTML !== html) element.innerHTML = html; };
  $('#model-slot').append($('#model-manager'));
  $('#model-manager').open = true;
  function updateModels() {
    const hw = state.hardware;
    $('#hardware').textContent = !state.online || !hw ? '等待本机服务提供硬件信息' :
      [hw.cpu, hw.threads + ' 线程 · ' + hw.memory_gb + ' GB 内存', hw.gpu.join(' / ') || '未检测到显示适配器',
        'Whisper 配置 ' + hw.whisper_device + ' · 模型盘可用 ' + (hw.disk_free_gb ?? '未知') + ' GB'].join('\n');
    advice = recommendModel(state.engine?.models || [], state.modelStatus || [], hw, state.project.audioMeta?.duration || 0);
    $('#model-advice').textContent = advice ? '推荐 ' + advice.label + ' · ' + advice.reason : '暂无可用识别模型';
    $('[data-studio="recommend"]').disabled = !advice || busy() || !state.online;
    setMarkup($('#translation-list'), (state.translationStatus?.models || []).map((m) =>
      `<div class="studio-row result-line"><span>${escape(m.label || m.id)}<small>${escape(m.license)} · ${escape(m.error || ({ ready: '已就绪', missing: '未下载', downloading: '下载中', error: '下载失败' })[m.state])}</small></span>${button('translation:' + m.id, m.state === 'ready' ? '检查 / 补齐' : '下载', m.state === 'downloading')}</div>`).join(''));
  }

  function showTerms() {
    const { suggestions, conflicts } = suggestTerms(state.project.lines, $('#term-editor').value);
    setMarkup($('#term-list'), suggestions.map(([name, count]) => button('term:' + name, name + ' × ' + count)).join('') || '没有新的高频候选词');
    setMarkup($('#term-audit'), '<h3>译法待核对 · ' + conflicts.length + '</h3>' + conflicts.slice(0, 80).map((c) =>
      button('find:' + encodeURIComponent(c.id), formatTime(c.start, 1) + '　' + c.source + ' → ' + c.target)).join(''));
  }

  function drawQueue() {
    const done = entries.filter((e) => e.status === '完成').length;
    $('#batch-info').textContent = '已完成 ' + done + ' / ' + entries.length + ' · 当前识别模型 ' + state.project.settings.model;
    $('[data-studio="choose-files"]').disabled = !!state.job?.batch;
    $('[data-studio="start-batch"]').disabled = busy() || done === entries.length;
    setMarkup($('#batch-list'), entries.map((entry, i) => `<div class="studio-row result-line"><span>${i + 1}. ${escape(entry.file.name)}<small>${escape(entry.status)}</small></span>${entry.result ? button('download:' + i, '下载 ' + entry.format.toUpperCase()) : ''}</div>`).join(''));
  }

  async function withJob(kind, task) {
    if (busy()) throw new Error('当前有任务运行中，请先等待完成。');
    if (kind === 'compare' && !state.online) throw new Error('请先连接本机服务。');
    const job = { controller: new AbortController(), started: Date.now(), [kind]: true };
    state.job = job;
    renderModels();
    try { await task(job.controller.signal); }
    finally { state.job = null; $('#job-status').textContent = ''; renderModels(); refreshRecent(); }
  }

  async function batch() {
    const settings = { ...state.project.settings, exportContent: 'original', exportFormat: $('#batch-format').value };
    await withJob('batch', (signal) => runQueue(entries, async (entry) => {
      const { file } = entry;
      const project = newProject();
      project.name = file.name.replace(/\.[^.]+$/, '');
      project.settings = { ...settings };
      const ext = file.name.split('.').at(-1).toLowerCase();
      if (['srt', 'lrc', 'vtt', 'ass'].includes(ext)) {
        if (file.size > 10 * 1048576) throw new Error('字幕超过 10 MB');
        project.lines = importCaptions(await file.text(), ext);
      } else {
        if (!state.online || !state.modelStatus?.some((m) => m.id === settings.model && m.state === 'ready')) throw new Error('请先连接服务并准备识别模型');
        attachAudio(project, file);
        const data = await transcribeMedia(apiUrl, state.engine, file, file.name, settings, signal);
        Object.assign(project, transcript(data, settings.model));
        project.audioMeta.duration = data.duration || 0;
        if (!project.lines.length) throw new Error('未检测到语音');
      }
      signal.throwIfAborted();
      const result = exportCaptions(project.lines, settings.exportFormat, { style: settings });
      await saveBatch(project);
      Object.assign(entry, { name: project.name, format: settings.exportFormat, result });
    }, signal, drawQueue));
    notify('队列已停止或处理完毕，请在批量处理面板查看结果。');
  }

  function drawComparison() {
    if (!comparison) return;
    $('#compare-source').textContent = formatTime(comparison.target.start) + ' – ' + formatTime(comparison.target.end) + '　' + comparison.target.text;
    $('#compare-list').innerHTML = comparison.results.map((row, i) =>
      `<div class="studio-row result-line"><span><small>${escape(row.model)} · ${escape(row.status)}</small>${escape(row.candidate?.text)}</span>${row.candidate ? button('pick:' + i, '选择候选', busy()) : ''}</div>`).join('');
  }
  function prepareComparison() {
    const target = selected();
    if (state.job?.compare && comparison) { drawComparison(); return; }
    if (!target || !state.track) throw new Error('请先选中字幕并等待音频解析完成。');
    if (state.clip || state.project.pendingResult) throw new Error('请先处理已有识别候选。');
    const models = (state.engine?.models || []).filter((m) => m.available && state.modelStatus?.some((s) => s.id === m.id && s.state === 'ready'));
    const options = models.map((m) => `<option value="${escape(m.id)}">${escape(m.label)}</option>`).join('');
    if (!comparison || !sameTarget(target, comparison.target)) {
      comparison = { target: { id: target.id, text: target.text, start: target.start, end: target.end }, results: [] };
      $('#model-a').innerHTML = $('#model-b').innerHTML = options;
      $('#model-a').value = models.find((m) => m.id === state.project.settings.model)?.id || models[0]?.id || '';
      $('#model-b').value = models.find((m) => m.id !== $('#model-a').value)?.id || '';
    } else if (!busy()) {
      for (const id of ['#model-a', '#model-b']) {
        const value = $(id).value; $(id).innerHTML = options;
        if (models.some((m) => m.id === value)) $(id).value = value;
      }
    }
    if (models.length >= 2 && $('#model-a').value === $('#model-b').value) {
      $('#model-b').value = models.find((m) => m.id !== $('#model-a').value).id;
    }
    if (models.length < 2) message('请在模型中心准备至少两个识别模型。');
    drawComparison();
  }
  async function compare() {
    const current = comparison;
    const ids = [$('#model-a').value, $('#model-b').value];
    if (!ids[0] || !ids[1] || ids[0] === ids[1]) throw new Error('请选择两个不同的已就绪模型。');
    const { target } = current;
    if (!state.track || !sameTarget(selected(), target) || target.end > state.track.duration + 0.05) throw new Error('请检查选句和音频范围。');
    const audio = clipWav(state.track, target.start, target.end);
    const settings = { ...state.project.settings };
    current.results = [];
    await withJob('compare', async (signal) => {
      for (const model of ids) {
        if (signal.aborted) break;
        const row = { model, status: '识别中…' };
        current.results.push(row); drawComparison();
        const start = performance.now();
        try {
          const data = await transcribeMedia(apiUrl, state.engine, audio, 'clip.wav', { ...settings, model }, signal, true);
          row.candidate = clipCandidate(data, target, model);
          row.status = row.candidate ? ((performance.now() - start) / 1000).toFixed(1) + ' 秒' : '未检测到语音';
        } catch (error) { row.status = signal.aborted ? '已停止' : error.message; }
        drawComparison();
      }
    });
    drawComparison();
  }

  function reset() {
    comparison = null;
    picture.pause(); picture.removeAttribute('src'); picture.load();
    picture.hidden = !isVideo(state.project.audioMeta) || !state.project.audioBlob;
    $('#preview').open = !picture.hidden;
    const style = subtitleStyle(state.project.settings);
    $('#captionSize').value = style.size; $('#captionPosition').value = style.position;
    $('#captionColor').value = style.color; $('#captionOutline').checked = style.outline;
    stylePreview();
    updateModels();
    return picture.hidden ? null : picture;
  }
  function stylePreview() {
    const style = subtitleStyle(state.project.settings);
    $('#size-label').textContent = style.size;
    const overlay = $('#overlay');
    overlay.style.color = style.color;
    overlay.style.fontSize = (style.size / 19.2) + 'cqw';
    overlay.dataset.position = style.position;
    overlay.classList.toggle('outlined', style.outline);
  }
  let lastPreview = -1, nextBoundary = 0;
  function preview(time, playing = false) {
    if (!$('#preview').open || (playing && time >= lastPreview && time < nextBoundary)) return;
    lastPreview = time;
    nextBoundary = Infinity;
    const mode = state.project.settings.exportContent;
    const lines = [];
    for (const item of state.project.lines) {
      if (item.start > time) nextBoundary = Math.min(nextBoundary, item.start);
      else if (time < item.end) {
        lines.push(item);
        nextBoundary = Math.min(nextBoundary, item.end);
      }
    }
    if (picture.hidden && !lines.length && selected()) lines.push(selected());
    const text = lines.map((item) => [mode !== 'translated' && item.text, mode !== 'original' && item.translation?.text].filter(Boolean).join('\n')).join('\n');
    if ($('#overlay').textContent !== text) $('#overlay').textContent = text;
  }
  function refresh() {
    const locked = !!(state.job || state.translationJob || state.processing);
    for (const node of document.querySelectorAll('[data-studio="stop"]')) node.hidden = !(state.job?.batch || state.job?.compare);
    $('[data-studio="compare"]').disabled = !state.track || !selected() || !state.online || !!state.clip || (locked && !state.job?.compare);
    $('[data-studio="compare-run"]').disabled = locked || !state.online || $('#model-a').options.length < 2;
    $('#model-a').disabled = $('#model-b').disabled = locked;
    $('[data-studio="save-terms"]').disabled = locked;
    if (modal.open && !$('#batch-page').hidden) drawQueue();
    if (modal.open && !$('#models-page').hidden) {
      $('[data-action="quick-model"]').disabled = busy();
      $('[data-studio="recommend"]').disabled = !advice || busy() || !state.online;
    }
    preview(state.current);
  }
  async function action(command) {
    const [name, value] = command.split(':');
    message('');
    if (Object.hasOwn(titles, name)) {
      if (name === 'compare') prepareComparison();
      if (name === 'batch') drawQueue();
      if (name === 'models') updateModels();
      if (name === 'terms') $('#term-editor').value = state.project.settings.translationGlossary || '';
      for (const key of Object.keys(titles)) $('#' + key + '-page').hidden = name !== key;
      $('#studio-title').textContent = titles[name];
      modal.showModal(); refresh();
      if (name === 'terms') showTerms();
      return;
    }
    switch (name) {
      case 'close': modal.close(); break;
      case 'stop': state.job?.controller.abort(); break;
      case 'recommend':
        if (!advice || busy()) return;
        Object.assign(state.project.settings, { model: advice.model, profile: advice.profile, searchMode: 'standard' });
        renderModels(); changed(); message('已选择 ' + advice.label); break;
      case 'translation': await prepareTranslationModel(value); break;
      case 'choose-files': $('#batch-files').click(); break;
      case 'start-batch': await batch(); break;
      case 'download': {
        const entry = entries[value];
        download(entry.result, entry.name + '.' + entry.format, 'text/plain;charset=utf-8'); break;
      }
      case 'term': $('#term-source').value = value; $('#term-target').focus(); break;
      case 'find': modal.close(); selectLine(decodeURIComponent(value)); break;
      case 'add-term': {
        const source = $('#term-source').value.trim(), target = $('#term-target').value.trim();
        if (!source || !target) throw new Error('请填写原文和译文。');
        const combined = [$('#term-editor').value.trim(), source + '=' + target].filter(Boolean).join('\n');
        parseGlossary(combined);
        if (combined.length > 12000) throw new Error('术语表超过 12000 字符。');
        $('#term-editor').value = combined;
        $('#term-source').value = $('#term-target').value = '';
        showTerms(); message('已加入草稿，点击保存并检查后用于翻译。'); break;
      }
      case 'save-terms': {
        if (busy()) return;
        const text = $('#term-editor').value;
        parseGlossary(text); state.project.settings.translationGlossary = text;
        changed(); showTerms(); message('术语表已保存。已有人工译文会保留，Sakura 将使用新术语。'); break;
      }
      case 'load-terms': $('#term-file').click(); break;
      case 'export-terms': parseGlossary($('#term-editor').value); download($('#term-editor').value, 'Kiko-terms.txt', 'text/plain;charset=utf-8'); break;
      case 'compare-run': await compare(); break;
      case 'pick': {
        if (busy() || !sameTarget(selected(), comparison.target)) throw new Error('原句已改变，请重新对比。');
        state.clip = { target: comparison.target, candidate: comparison.results[value].candidate };
        state.clipMessage = ''; modal.close(); clipUi(); $('#clip-result').scrollIntoView({ block: 'nearest' }); break;
      }
    }
  }

  document.addEventListener('click', (event) => {
    const target = event.target.closest('[data-studio]');
    if (target) action(target.dataset.studio).catch((error) => modal.open ? message(error.message) : notify(error.message));
  });
  $('#batch-files').onchange = (event) => {
    entries = [...event.target.files].map((file) => ({ file, status: '等待' }));
    event.target.value = ''; drawQueue();
  };
  $('#term-file').onchange = async (event) => {
    const file = event.target.files[0]; event.target.value = '';
    if (!file) return;
    try {
      if (file.size > 48000) throw new Error('术语文件过大。');
      const text = await file.text();
      if (text.length > 12000) throw new Error('术语表超过 12000 字符。');
      parseGlossary(text); $('#term-editor').value = text; showTerms(); message('已导入草稿，保存后替换项目术语表。');
    } catch (error) { message(error.message); }
  };
  $('#preview').ontoggle = () => preview(state.current);
  for (const id of ['captionColor', 'captionSize', 'captionOutline', 'captionPosition']) {
    $('#' + id).oninput = (event) => {
      state.project.settings[id] = id === 'captionOutline' ? (event.target.checked ? 'on' : 'off') : event.target.value;
      stylePreview(); changed();
    };
  }
  return { refresh, reset, preview, updateModels };
}
