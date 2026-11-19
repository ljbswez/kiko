import './styles.css';
import { newProject, line, uid, parseTime, formatTime, validateLines, parseLrc, parseSrt, exportCaptions, portableProject, parseProject, splitLine, mergeLines, replaceAll, History, translationCurrent, applyTranslations, parseGlossary, translationRecipe, translationContext, translationProvenance, translationContextCurrent, translationDocument } from './editor.js';
import { projectAudit, translationOptions, translationBatches } from './workflow.js';
import { SaveQueue, saveProject, getProject, listProjects, getActiveProject, setActiveProject } from './storage.js';

const apiUrl = (import.meta.env.VITE_KIKO_API_URL || '').replace(/\/$/, '');
const $ = (selector) => document.querySelector(selector);
const escape = (text) => String(text ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const state = { project: newProject(), history: new History(), selected: null, query: '', onlyUnreviewed: false, qualityFilter: '', deferredRows: false, limit: 200,
  engine: null, online: false, audio: null, url: '', current: 0, job: null, translationJob: null, translationStatus: null, editGroup: null, caret: null, audition: null, active: null, save: 'idle', importing: false };
let noticeTimer;
const audioAccept = 'audio/*,.wav,.mp3,.m4a,.flac,.ogg,.opus,.aac,.mp4,.webm,.wma,.aiff';
const importAccept = audioAccept + ',.lrc,.srt,.json';

$('#app').innerHTML = `
<div class="app-shell">
  <aside class="sidebar">
    <div class="brand"><div class="brand-mark">k</div><div><strong>KIKO</strong><span>LOCAL AUDIO WORKSPACE</span></div></div>
    <button class="new-project" data-action="new"><span>＋</span>新建项目</button>
    <div class="project-list"><div class="eyebrow">最近项目 · 本机</div><div id="recent"><p class="muted">正在读取…</p></div></div>
    <div class="side-bottom"><p class="muted">音频与文字保存在当前浏览器。清除网站数据会删除本地项目，请定期备份。</p><button class="ghost" data-action="backup">备份项目 JSON</button></div>
  </aside>
  <main class="main">
    <header class="topbar"><nav class="workspace-nav" aria-label="工作台导航"><a href="#editor">字幕编辑</a><a href="#recognition">语音识别</a><a href="#translation">翻译</a></nav><div class="top-actions"><span id="save-status" role="status">尚未保存</span><button class="ghost" data-action="save">立即保存</button><button class="ghost" data-action="backup">项目备份</button></div></header>
    <div class="workspace">
      <div class="title-row"><div><div class="eyebrow">日语音频工作台</div><label class="sr-only" for="project-name">项目名称</label><input id="project-name" class="project-name" maxlength="200" placeholder="未命名项目"><p>导入音频，识别日语，再逐句回听与校对。</p></div><div class="title-actions"><button class="primary" data-action="import">导入文件</button><div class="export-tools" role="group" aria-label="字幕导出"><select id="export-content" aria-label="导出内容"><option value="original">原文</option><option value="translated">仅译文</option><option value="bilingual">双语（原文 + 译文）</option></select><select id="export-format" aria-label="导出格式"><option value="lrc">LRC 歌词</option><option value="srt">SRT 字幕</option><option value="txt">纯文本 TXT</option></select><button id="export" class="ghost" data-action="export">导出</button></div></div></div>
      <div id="storage-error" class="banner error" hidden>本地保存失败。请先下载项目备份，并保留原音频。<button data-action="backup">下载备份</button><button data-action="save">重试保存</button></div>
      <div id="pending" class="banner" hidden></div>
      <section class="quality-card" aria-label="项目质量与处理进度"><div><b>完成路径</b><p id="quality-summary" role="status">导入音频或字幕后开始检查。</p></div><div class="quality-actions"><button class="ghost" data-action="review-source">回听原文</button><button class="ghost" data-action="review-translation">复核译文</button><button class="ghost" data-action="review-timing">检查时间</button><button class="ghost" data-action="review-all">显示全部</button></div><p id="quality-detail" class="muted">提示帮助定位问题，不代表模型已经判断语义正确。</p></section>
      <section class="player-card" aria-label="音频播放器">
        <div class="player-head"><div class="track-meta"><div class="cover">♫</div><div><b id="audio-name">尚未关联音频</b><span id="audio-info">支持音频、LRC、SRT 和 Kiko JSON 项目</span></div></div><button class="ghost" data-action="relink">关联 / 更换音频</button></div>
        <p id="audio-message" class="muted"></p>
        <div class="scrub"><span id="current-time">00:00</span><input id="seek" type="range" min="0" max="1" step="0.01" value="0" aria-label="播放位置"><span id="duration">00:00</span></div>
        <div class="controls"><button class="control" data-action="back" aria-label="后退五秒">−5s</button><button id="play" class="control play" data-action="play" aria-label="播放">▶</button><button class="control" data-action="forward" aria-label="前进五秒">+5s</button><label><input id="loop" type="checkbox">循环当前句</label><label><input id="follow" type="checkbox" checked>跟随播放</label><div class="control-spacer"></div><select id="speed" aria-label="播放速度"><option value="0.5">0.5×</option><option value="0.75">0.75×</option><option value="1" selected>1×</option><option value="1.25">1.25×</option><option value="1.5">1.5×</option><option value="2">2×</option></select><label class="volume">音量 <input id="volume" class="volume-range" type="range" min="0" max="1" step="0.05" value="0.8"></label></div>
      </section>
      <div class="content-grid">
        <section id="editor" tabindex="-1" class="lyrics-panel" aria-label="字幕编辑器">
          <div class="panel-head"><div><h2>文字与时间轴</h2><p id="counts"></p></div><div class="panel-tools"><button class="ghost" id="undo" data-action="undo" aria-label="撤销">↶</button><button class="ghost" id="redo" data-action="redo" aria-label="重做">↷</button><button class="ghost" data-action="add">＋ 新增句</button></div></div>
          <div class="search-tools"><label class="search">查找 <input id="search" type="search" placeholder="搜索原文或译文" autocomplete="off"></label><label><input id="unreviewed" type="checkbox">只看待校对</label><details><summary>批量替换</summary><div class="replace-tools"><input id="replacement" placeholder="替换为（可为空）" aria-label="替换文字"><button class="ghost" data-action="replace">替换全项目原文</button></div></details></div>
          <div id="rows" class="lyrics-list"></div><div class="lyrics-foot"><span id="visible-count" role="status"></span><button id="more" data-action="more" hidden>再显示 200 句</button></div>
        </section>
        <aside class="inspector">
          <div class="inspector-head"><h2>逐句校对</h2><span class="muted">Alt + Enter 回听</span></div><div id="selection" class="edit-section"></div>
          <section id="recognition" tabindex="-1" class="recognition-card"><h2>本地日语识别</h2><p id="engine-status" class="muted" role="status">正在连接服务…</p><div id="model-controls"></div><button id="recognize" class="recognize" data-action="recognize">开始识别</button><button id="stop" class="ghost" data-action="stop" hidden>停止等待结果</button><p id="job-status" class="recognition-note" role="status"></p><p class="privacy">文件仅发送到本机服务。首次使用模型可能需要下载。</p></section>
          <section id="translation" tabindex="-1" class="recognition-card translation-card" aria-label="本地翻译"><h2>本地翻译</h2><label for="translation-model">翻译模型</label><select id="translation-model"></select><p id="translation-description" class="muted"></p><label for="translation-source">原文语言</label><select id="translation-source"><option value="ja">日语</option><option value="zh">中文</option><option value="en">英语</option><option value="ko">韩语</option></select><label for="translation-target">译文语言</label><select id="translation-target"><option value="zh">中文</option><option value="en">英语</option><option value="ja">日语</option><option value="ko">韩语</option></select><label for="translation-glossary">术语表（每行 日文=中文 #备注）</label><textarea id="translation-glossary" rows="4" maxlength="12000" placeholder="美咲=美咲 #女角色名&#10;先輩=前辈"></textarea><p class="muted">Sakura 自动参考前后各三句；原文越准确，译文越可靠。识别后建议先校对人名和否定句。</p><p id="translation-model-status" class="recognition-note" role="status">正在连接…</p><button id="translation-download" class="ghost" data-action="translation-download">下载翻译模型</button><button id="translate" class="recognize" data-action="translate">翻译未译句 / 更新旧译文</button><button id="translate-selected" class="ghost" data-action="translate-selected">重译当前句</button><button class="ghost" data-action="translation-manual">为当前句添加手工译文</button><button id="translation-stop" class="ghost" data-action="translation-stop" hidden>停止等待翻译</button><p id="translation-job-status" class="recognition-note" role="status"></p><p class="privacy">文字仅在本机翻译；模型下载完成后可离线使用。应用不添加 NSFW 关键词过滤。译文可能误译、漏译，请逐句校对。</p><a id="translation-source-link" href="https://huggingface.co/SakuraLLM/Sakura-GalTransl-7B-v3.7" target="_blank" rel="noreferrer">模型来源与许可</a></section>
          <details class="edit-section"><summary>模型管理与首次下载</summary><p class="muted">首次使用建议 Small 快速体验。权重按需下载，完成后可离线使用。Qwen 会同时准备强制对齐模型；跨模型复核还需要 Large v3。</p><button class="ghost" data-action="quick-model">选择 Small 快速体验</button><div id="model-downloads" aria-live="polite">连接服务后可查看模型状态。</div><p id="model-path" class="muted"></p></details>
          <div id="reviews" class="edit-section"></div>
          <details class="edit-section"><summary>快捷键与文件说明</summary><p class="muted">空格：播放 / 暂停（输入框外）<br>Alt + Enter：回听当前句<br>Alt + ↑ / ↓：上一个 / 下一个可见片段<br>Ctrl + Z / Shift + Z：撤销 / 重做<br>Ctrl + S：保存项目<br>Ctrl + O：导入文件</p><p class="muted">可以同时选择或拖入一份音频和一份 LRC / SRT 字幕。JSON 备份包含文字、时间和设置；重新导入后请关联原音频。</p></details>
        </aside>
      </div>
    </div>
  </main>
</div><input id="file" type="file" multiple hidden accept="${importAccept}"><div id="notice" role="status" hidden></div><div id="drop-overlay" hidden>松开以导入文件</div>`;
$('#app').inert = true;

function notify(message) {
  $('#notice').textContent = message; $('#notice').hidden = false;
  clearTimeout(noticeTimer); noticeTimer = setTimeout(() => { $('#notice').hidden = true; }, 6000);
}
const saver = new SaveQueue(saveProject, (status) => {
  state.save = status;
  $('#save-status').textContent = ({ pending: '有未保存修改', saving: '正在保存…', saved: '已保存在本机', error: '保存失败' })[status] || '尚未保存';
  if (status === 'error' || status === 'saved') $('#storage-error').hidden = status !== 'error';
  if (status === 'saved') refreshRecent();
});
function changed() { state.project.updatedAt = Date.now(); saver.schedule(state.project); counts(); }
function historyContext() { return { qualityChecks: state.project.qualityChecks, pendingResult: state.project.pendingResult || null }; }
function checkpoint() { state.editGroup = null; state.history.checkpoint(state.project.lines, state.selected, historyContext()); }
function counts() {
  const lines = state.project.lines;
  $('#counts').textContent = `${lines.length} 句 · ${lines.filter((item) => item.reviewed).length} 句已校对`;
  $('#undo').disabled = !state.history.past.length; $('#redo').disabled = !state.history.future.length;
  $('#export').disabled = !lines.length;
  $('.search-tools').hidden = !lines.length;
  $('.quality-card').hidden = !lines.length;
  translationUi();
  renderQuality();
}
function renderQuality() {
  const audit = projectAudit(state.project); state.audit = audit;
  $('#quality-summary').textContent = audit.total ? `${audit.total} 句 · 原文待确认 ${audit.sourcePending} · 译文待处理 ${audit.translationPending} · 时间待核对 ${audit.timingPending}` : '导入音频或字幕后开始检查。';
  const stages = { source: '原文', translation: '译文', timing: '时间' };
  if (state.qualityFilter) $('#quality-summary').textContent += ` · 当前只看${stages[state.qualityFilter]}问题`;
  for (const stage of ['source', 'translation', 'timing', 'all']) $(`[data-action="review-${stage}"]`)?.setAttribute('aria-pressed', String(state.qualityFilter === (stage === 'all' ? '' : stage)));
  const selectedIssues = audit.entries.find((entry) => entry.id === state.selected)?.issues || [];
  const byId = new Map(audit.entries.map((entry) => [entry.id, entry]));
  const reviewed = $('#translation-reviewed');
  if (reviewed) reviewed.checked = !!selected()?.translation?.reviewed && !selectedIssues.some((issue) => issue.code === 'stale');
  $('#quality-detail').textContent = audit.settingsError || (selectedIssues.length ? `当前句：${selectedIssues.map((issue) => issue.message).join('；')}` : '提示帮助定位问题，不代表模型已经判断语义正确。导出前建议完成原文、译文和时间复核。');
  document.querySelectorAll('[data-translation-status]').forEach((entry) => {
    const issue = byId.get(entry.dataset.translationStatus)?.issues.find((item) => item.code === 'stale');
    entry.textContent = issue ? '· 原文 / 上下文或设置变化，请复核' : '';
  });
}
function renderCompletedRows() {
  const active = document.activeElement;
  if (!$('#selection').contains(active)) renderSelection();
  if (active?.dataset?.text || active?.dataset?.translation || ['start', 'end'].includes(active?.id)) { state.deferredRows = true; counts(); return; }
  state.deferredRows = false; renderRows();
}
const languageLabels = { ja: '日语', zh: '中文', en: '英语', ko: '韩语' };
function translationMarkup(item, document) {
  if (!item.translation) return '';
  const settings = state.project.settings; let recipe;
  try { recipe = translationRecipe(settings.translationModel, settings.translationModel === 'sakura-galtransl-7b-v3.7' ? parseGlossary(settings.translationGlossary) : []); } catch { /* Invalid glossary is reported when translation starts. */ }
  const current = translationCurrent(item, settings.translationSource, settings.translationTarget, settings.translationModel, recipe, document);
  return `<label class="translation-label">${escape(languageLabels[item.translation.target] || item.translation.target)}译文 · ${item.translation.reviewed && current ? '已确认' : item.translation.edited ? '手工编辑 · 待确认' : String(item.translation.model || '').startsWith('sakura') ? 'Sakura · 待确认' : 'M2M100 · 待确认'} <span data-translation-status="${escape(item.id)}">${current ? '' : '· 原文 / 上下文或设置变化，请更新'}</span><textarea class="caption translation-caption" rows="2" data-translation="${escape(item.id)}" aria-label="${escape(formatTime(item.start, 2))} 的译文">${escape(item.translation.text)}</textarea>${item.translation.warnings?.length ? `<span class="translation-warning">⚠ ${item.translation.warnings.map(escape).join('；')}</span>` : ''}</label>`;
}
function translationUi() {
  const settings = state.project.settings; const busy = !!state.translationJob;
  const models = state.translationStatus?.models || [];
  const choices = models.map((item) => `<option value="${escape(item.id)}" ${item.id === settings.translationModel ? 'selected' : ''}>${escape(item.label || item.id)}</option>`).join('');
  if (state.translationChoices !== choices) { $('#translation-model').innerHTML = choices; state.translationChoices = choices; }
  const model = models.find((item) => item.id === settings.translationModel); const available = model?.available ?? state.translationStatus?.available;
  $('#translation-model').disabled = busy;
  $('#translation-model').value = settings.translationModel;
  $('#translation-description').textContent = model ? `${model.context ? '支持上下文与术语表' : '快速备用；不使用上下文与术语表'} · ${model.license || ''}` : '选择翻译模型';
  $('#translation-glossary').disabled = busy || !model?.glossary;
  if ($('#translation-glossary') !== document.activeElement) $('#translation-glossary').value = settings.translationGlossary || '';
  $('#translation-source-link').href = model?.source_url || 'https://huggingface.co/SakuraLLM/Sakura-GalTransl-7B-v3.7';
  $('#translation-source').value = settings.translationSource || 'ja'; $('#translation-target').value = settings.translationTarget || 'zh';
  $('#translation-source').disabled = $('#translation-target').disabled = busy;
  $('#translation-model-status').textContent = !state.online ? '请先启动本机服务。' : !state.translationStatus ? '当前服务不支持翻译，请重新启动 Kiko。' : ({ ready: available ? '模型已就绪 · 可离线翻译' : '运行环境缺失，请重新准备模型', downloading: '模型 / 运行程序下载中，请稍候…', error: '下载失败，可点击重试', missing: '首次使用请下载模型；Sakura 同时准备本地运行程序' })[model?.state] || '等待检查模型';
  const runtime = state.translationStatus?.runtime;
  if (model?.engine === 'llama.cpp' && runtime) {
    $('#translation-model-status').textContent += ` · ${runtime.backend === 'vulkan' ? 'Vulkan GPU' : 'CPU'} · ${runtime.threads} 线程${runtime.tuned ? ' · 已按本机实测选择' : ''}`;
    if (runtime.fallback_reason) $('#translation-model-status').textContent += ` · ${runtime.fallback_reason}`;
  }
  if (model?.error) $('#translation-model-status').textContent += ` · ${model.error}`;
  $('#translation-download').hidden = model?.state === 'ready' && available;
  $('#translation-download').disabled = !state.online || !model || model?.state === 'downloading';
  $('#translation-download').textContent = model?.state === 'error' ? '重试下载翻译模型' : '下载翻译模型';
  const disabled = !state.online || !available || model?.state !== 'ready' || busy || !!state.job || settings.translationSource === settings.translationTarget;
  $('#translate').disabled = disabled || !state.project.lines.some((item) => item.text.trim());
  $('#translate-selected').disabled = disabled || !selected()?.text.trim();
  $('#translation-stop').hidden = !busy;
}
async function refreshRecent() {
  try {
    const projects = await listProjects();
    $('#recent').innerHTML = projects.map((project) => `<button class="project ${project.id === state.project.id ? 'active' : ''}" data-project="${escape(project.id)}"><i></i><span><b>${escape(project.name)}</b><small>${project.count} 句 · ${escape(new Date(project.updatedAt).toLocaleDateString())}</small></span></button>`).join('') || '<p class="muted">导入文件或开始编辑后，项目会自动保存在这里。</p>';
  } catch { $('#recent').innerHTML = '<p class="muted">本地存储暂不可用，请使用 JSON 备份。</p>'; }
}
function visibleLines() {
  const audit = state.qualityFilter ? projectAudit(state.project) : null;
  const selectedIds = audit ? new Set(audit.entries.filter((entry) => entry.issues.some((issue) => issue.stage === state.qualityFilter)).map((entry) => entry.id)) : null;
  return state.project.lines.filter((item) => (!state.query || item.text.includes(state.query) || item.translation?.text.includes(state.query)) && (!state.onlyUnreviewed || !item.reviewed) && (!selectedIds || selectedIds.has(item.id)));
}
function emptyRows() {
  if (state.project.lines.length) return '<div class="empty-state"><b>没有匹配的片段</b><p>可以更换关键词，或清除筛选查看全部字幕。</p><button class="ghost" data-action="review-all">清除筛选</button></div>';
  if (state.project.audioBlob) return '<div class="empty-state"><b>音频已就绪</b><p>选择模型后开始识别，或导入已有字幕与音频一起校对。</p><a class="primary" href="#recognition">前往识别设置</a><button class="ghost" data-action="import-subtitles">导入字幕</button></div>';
  return '<div class="empty-state"><b>导入音频或字幕</b><p>将文件拖到这里。也可以同时导入一份音频和一份 LRC 或 SRT 字幕。</p><button class="primary" data-action="import">选择文件</button></div>';
}
function renderRows() {
  const lines = visibleLines();
  const filtered = !!(state.query || state.onlyUnreviewed || state.qualityFilter);
  if (filtered && !lines.some((item) => item.id === state.selected)) {
    state.selected = lines[0]?.id || null;
    state.editGroup = null; state.caret = null;
    renderSelection();
  }
  const document = translationDocument(state.project.lines);
  $('#rows').innerHTML = lines.slice(0, state.limit).map((item) => `<article class="lyric-row ${item.id === state.selected ? 'selected-row' : ''}" data-id="${escape(item.id)}"><button class="line-time" data-listen="${escape(item.id)}" aria-label="回听 ${escape(formatTime(item.start))}">${formatTime(item.start, 2)}<br><span>▶ 回听</span></button><div class="line-body"><textarea class="caption" rows="2" aria-label="${escape(formatTime(item.start, 2))} 的字幕" data-text="${escape(item.id)}">${escape(item.text)}</textarea><span class="line-meta">${item.reviewed ? '✓ 已校对' : '待校对'} · ${item.timestampType === 'manual' ? '手动时间' : item.timestampType === 'word' ? '逐词时间' : '片段范围，请回听校准'}</span>${translationMarkup(item, document)}</div></article>`).join('') || emptyRows();
  $('#visible-count').textContent = filtered ? `匹配 ${lines.length} 句 · 项目共 ${state.project.lines.length} 句` : `共 ${lines.length} 句`;
  if (lines.length > state.limit) $('#visible-count').textContent += ` · 已显示 ${state.limit} 句`;
  $('#more').hidden = lines.length <= state.limit; counts(); syncPlayback();
}
function selected() { return state.project.lines.find((item) => item.id === state.selected); }
function revealSelected(focusField) {
  const row = [...document.querySelectorAll('.lyric-row')].find((entry) => entry.dataset.id === state.selected);
  if (!row) return;
  if (focusField) (row.querySelector(focusField) || row.querySelector('[data-text]')).focus({ preventScroll: true });
  row.scrollIntoView({ block: 'nearest' });
}
function resetFilters() {
  state.query = ''; state.onlyUnreviewed = false; state.qualityFilter = ''; state.limit = 200;
  $('#search').value = ''; $('#unreviewed').checked = false;
}
function select(id) {
  if (state.selected === id) return;
  state.selected = id; state.editGroup = null; state.caret = null;
  document.querySelectorAll('.lyric-row').forEach((row) => row.classList.toggle('selected-row', row.dataset.id === id));
  renderSelection();
  renderQuality();
}
function renderSelection() {
  translationUi();
  const item = selected();
  const translationReviewed = item?.translation?.reviewed && !projectAudit(state.project).entries.find((entry) => entry.id === item.id)?.issues.some((issue) => issue.code === 'stale');
  $('#selection').innerHTML = item ? `<div class="time-fields"><label>开始<input id="start" value="${formatTime(item.start)}" inputmode="decimal"></label><label>结束<input id="end" value="${formatTime(item.end)}" inputmode="decimal"></label></div><div class="edit-actions"><button class="ghost" data-action="set-start">当前位置 → 开始</button><button class="ghost" data-action="set-end">当前位置 → 结束</button><button class="ghost" data-action="audition">回听当前句</button><button class="ghost" data-action="split">在播放位置拆分</button><button class="ghost" data-action="merge">与下一句合并</button><button class="ghost danger" data-action="delete">删除此句</button></div><label class="review-toggle"><input id="reviewed" type="checkbox" ${item.reviewed ? 'checked' : ''}>原文已回听确认</label>${item.translation ? `<label class="review-toggle"><input id="translation-reviewed" type="checkbox" ${translationReviewed ? 'checked' : ''}>译文已核对确认</label>` : ''}<p class="muted">拆分文字使用编辑框中的光标位置。时间格式：01:23.450。</p>` : '<p class="muted">选择一句，调整时间、拆分或合并。</p>';
}
function renderPending() {
  $('#pending').hidden = !state.project.pendingResult;
  $('#pending').innerHTML = state.project.pendingResult ? '已保留当前字幕与译文，新识别结果等待采用。<button data-action="apply-result">采用新结果（可撤销）</button><button data-action="discard-result">保留当前文字</button>' : '';
}
function renderReviews() {
  const checks = state.project.qualityChecks || [];
  $('#reviews').innerHTML = checks.length ? `<details class="review-results"><summary>识别候选记录 · ${checks.length} 段</summary><p class="muted">这是识别时的候选记录，编辑文字后不会自动更新。</p>${checks.map((check) => `<div class="review-item"><button class="ghost" data-review="${Number(check.startMs) / 1000}">${formatTime(Number(check.startMs) / 1000, 1)} 回听</button><p>选择：${escape(check.selected)}${check.status === 'partial' ? ' · 部分复核失败' : ''}</p>${['original', 'contrast', 'repair', 'whisper'].filter((name) => check[name]?.text).map((name) => `<p><b>${escape(name)}</b><br>${escape(check[name].text)}</p>`).join('')}</div>`).join('')}</details>` : '';
}
const labels = { standard: '标准处理', longform: '长录音分段', longform_verified: '长篇增强（实验）' };
function renderModels() {
  const settings = state.project.settings;
  const models = state.engine?.models?.filter((model) => model.available) || [];
  if (models.length && !models.some((model) => model.id === settings.model)) settings.model = models[0].id;
  const capability = models.find((model) => model.id === settings.model);
  const profiles = capability?.profiles || [settings.profile];
  if (!profiles.includes(settings.profile)) settings.profile = profiles[0];
  if (!['standard', 'expanded'].includes(settings.searchMode)) settings.searchMode = 'standard';
  if (!['cross_model', 'repair_only'].includes(settings.verificationStrategy)) settings.verificationStrategy = 'cross_model';
  $('#model-controls').innerHTML = `<label for="model">识别模型</label><select id="model" ${state.job ? 'disabled' : ''}>${models.length ? models.map((model) => `<option value="${escape(model.id)}" ${model.id === settings.model ? 'selected' : ''}>${escape(model.label || model.id)}</option>`).join('') : `<option>${escape(settings.model)}（等待连接）</option>`}</select><label for="profile">处理方式</label><select id="profile" ${state.job ? 'disabled' : ''}>${profiles.map((profile) => `<option value="${escape(profile)}" ${profile === settings.profile ? 'selected' : ''}>${escape(labels[profile] || profile)}</option>`).join('')}</select><p class="recognition-note">${settings.profile === 'longform_verified' ? '实验复核不能保证更准确，长录音实测仍推荐 Turbo 标准配置。' : '标准处理适合短片段；长录音分段可减少跨段重复。'}</p>${state.engine?.recommended_longform ? '<button class="ghost" data-action="recommend">使用长录音实测推荐</button>' : ''}<details><summary>高级识别设置</summary><label for="search-mode">搜索方式</label><select id="search-mode" ${capability?.search === false || state.job ? 'disabled' : ''}>${[['standard', '标准'], ['expanded', '扩展搜索（较慢）']].map(([value, label]) => `<option value="${value}" ${value === settings.searchMode ? 'selected' : ''}>${label}</option>`).join('')}</select><label for="hotwords">关键词 / 专有名词</label><input id="hotwords" maxlength="500" value="${escape(settings.hotwords)}" placeholder="人名、地名，用逗号分隔" ${capability?.hotwords === false || state.job ? 'disabled' : ''}>${settings.profile === 'longform_verified' ? `<label for="verification">复核策略</label><select id="verification" ${state.job ? 'disabled' : ''}><option value="cross_model" ${settings.verificationStrategy === 'cross_model' ? 'selected' : ''}>跨模型复核</option><option value="repair_only" ${settings.verificationStrategy === 'repair_only' ? 'selected' : ''}>仅修复候选（实验对比）</option></select>` : ''}</details>`;
  state.renderedModels = JSON.stringify(state.engine);
  jobUi();
}
function jobUi() {
  $('#engine-status').textContent = state.online ? `服务已连接 · ${state.engine?.version || ''} · API ${state.engine?.api_version || 1}` : '服务未连接。请启动 Kiko.exe；源码版运行 npm start。文字仍可编辑与备份。';
  $('#recognize').disabled = !state.online || !state.project.audioBlob || !!state.job || !!state.translationJob;
  $('#recognize').textContent = state.job ? '正在识别…' : '开始识别'; $('#stop').hidden = !state.job;
  if (state.job) $('#job-status').textContent = `已等待 ${Math.floor((Date.now() - state.job.started) / 1000)} 秒。模型加载和长录音识别可能需要较长时间。`;
  translationUi();
}
function duration() { return state.audio?.duration && Number.isFinite(state.audio.duration) ? state.audio.duration : state.project.audioMeta?.duration || Math.max(0, ...state.project.lines.map((item) => item.end)); }
function playerInfo() {
  $('#play').disabled = !state.audio;
  $('#seek').disabled = !duration();
  $('#audio-name').textContent = state.project.audioMeta?.name || '尚未关联音频';
  $('#audio-info').textContent = state.project.audioMeta ? `${(state.project.audioMeta.size / 1048576).toFixed(1)} MB · ${formatTime(duration(), 0)}` : '导入音频、LRC、SRT 或 Kiko JSON 项目';
  $('#audio-message').textContent = state.project.audioMeta && !state.project.audioBlob ? '此项目尚未关联音频，请选择原文件后回听。' : '';
  $('#seek').max = String(duration() || 1); $('#duration').textContent = formatTime(duration(), 0); jobUi(); syncPlayback();
}
function syncPlayback() {
  $('#seek').value = String(state.current); $('#current-time').textContent = formatTime(state.current, 1);
  $('#play').textContent = state.audio && !state.audio.paused ? 'Ⅱ' : '▶';
  $('#play').setAttribute('aria-label', state.audio && !state.audio.paused ? '暂停' : '播放');
  const active = state.project.lines.find((item) => state.current >= item.start && state.current < item.end)?.id;
  document.querySelectorAll('.lyric-row').forEach((row) => row.classList.toggle('now', row.dataset.id === active));
  if (active !== state.active) {
    state.active = active;
    if ($('#follow').checked && !state.query && !state.onlyUnreviewed && !state.qualityFilter && !['TEXTAREA', 'INPUT', 'SELECT'].includes(document.activeElement.tagName)) {
      const index = state.project.lines.findIndex((item) => item.id === active);
      if (index >= state.limit) { state.limit = index + 50; renderRows(); }
      [...document.querySelectorAll('.lyric-row')].find((row) => row.dataset.id === active)?.scrollIntoView({ block: 'nearest' });
    }
  }
}
function seek(time) { state.current = Math.min(duration(), Math.max(0, Number(time) || 0)); if (state.audio) state.audio.currentTime = state.current; syncPlayback(); }
async function play() {
  if (!state.audio) return notify('请先关联音频。');
  if (!state.audio.paused) { state.audio.pause(); state.audition = null; return; }
  try { await state.audio.play(); } catch { notify('无法播放音频，请尝试 WAV 或 MP3 文件。'); }
}
async function audition() {
  const item = selected();
  if (!item || !state.audio) return notify('请先选择一句并关联音频。');
  if (item.end <= item.start) return notify('请先设置有效的开始和结束时间。');
  seek(item.start); state.audition = item.id;
  try { await state.audio.play(); } catch { notify('音频播放失败，请重新关联文件。'); }
}
function bindAudio() {
  if (state.audio) { state.audio.onplay = state.audio.onpause = state.audio.ontimeupdate = state.audio.onended = state.audio.onloadedmetadata = state.audio.onerror = null; state.audio.pause(); }
  if (state.url) URL.revokeObjectURL(state.url);
  state.audio = null; state.url = ''; state.current = 0; state.active = null; state.audition = null;
  if (state.project.audioBlob) {
    const id = state.project.id;
    state.url = URL.createObjectURL(state.project.audioBlob); const audio = new Audio(state.url); state.audio = audio;
    audio.volume = Number($('#volume').value); audio.playbackRate = Number($('#speed').value);
    audio.onloadedmetadata = () => { if (id !== state.project.id) return; if (Number.isFinite(audio.duration)) { state.project.audioMeta.duration = audio.duration; changed(); } playerInfo(); };
    audio.onerror = () => { if (id === state.project.id) $('#audio-message').textContent = '浏览器无法解码此音频。可尝试转换成 WAV / MP3；本地识别仍可尝试读取原文件。'; };
    audio.onplay = audio.onpause = syncPlayback;
    audio.ontimeupdate = () => {
      if (id !== state.project.id) return;
      state.current = audio.currentTime;
      const item = $('#loop').checked ? selected() : state.project.lines.find((entry) => entry.id === state.audition);
      if (item && item.end > item.start && state.current >= item.end) {
        if ($('#loop').checked) { audio.currentTime = item.start; state.current = item.start; }
        else { audio.pause(); state.audition = null; }
      }
      syncPlayback();
    };
    audio.onended = () => { const item = selected(); if ($('#loop').checked && item && item.end > item.start && item.start < audio.duration) { audio.currentTime = item.start; audio.play().catch(() => {}); } else { state.audition = null; syncPlayback(); } };
  }
  playerInfo();
}
async function leaveCurrent() {
  if (state.job || state.translationJob) { notify('请先等待识别 / 翻译结束，或停止等待结果后切换项目。'); return false; }
  try { await saver.flush(); return true; } catch { notify('项目尚未保存。请重试保存，或下载备份后再关闭页面。'); return false; }
}
function renderProject() {
  // Existing IndexedDB projects predate translation settings.
  if (!languageLabels[state.project.settings.translationSource]) state.project.settings.translationSource = 'ja';
  if (!languageLabels[state.project.settings.translationTarget]) state.project.settings.translationTarget = 'zh';
  if (!['sakura-galtransl-7b-v3.7', 'm2m100-418m-int8'].includes(state.project.settings.translationModel)) state.project.settings.translationModel = state.project.settings.translationSource === 'ja' && state.project.settings.translationTarget === 'zh' ? 'sakura-galtransl-7b-v3.7' : 'm2m100-418m-int8';
  state.project.settings.translationGlossary ||= '';
  $('#save-status').textContent = '修改后自动保存';
  $('#project-name').value = state.project.name; state.selected = state.project.lines[0]?.id || null; state.history = new History();
  resetFilters(); state.deferredRows = false; state.editGroup = null; state.caret = null;
  $('#job-status').textContent = '';
  $('#translation-job-status').textContent = '';
  renderRows(); renderSelection(); renderModels(); renderReviews(); renderPending(); bindAudio(); refreshRecent();
}
async function activate(project) { state.project = project; renderProject(); try { await setActiveProject(project.id); } catch { /* Saving reports a concrete error on the first edit. */ } }
function isAudioFile(file) {
  return file.type.startsWith('audio/') || /\.(wav|mp3|m4a|flac|ogg|opus|aac|mp4|webm|wma|aiff)$/i.test(file.name);
}
function attachAudio(project, file) {
  project.audioBlob = file;
  project.audioMeta = { name: file.name, size: file.size, type: file.type, lastModified: file.lastModified, duration: 0 };
}
async function importFiles(files, relink = false) {
  if (!files.length || $('#app').inert || state.importing) return;
  state.importing = true;
  try {
    if (!(await leaveCurrent())) return;
    const pair = files.length === 2 && !relink;
    const file = pair ? files.find((entry) => /\.(lrc|srt)$/i.test(entry.name)) : files[0];
    const audio = pair && file && files.find((entry) => entry !== file && isAudioFile(entry));
    if (files.length > 1 && !audio) throw new Error('请选择一个文件，或同时选择一份音频和一份 LRC / SRT 字幕。');
    const extension = file.name.split('.').at(-1).toLowerCase();
    if (!relink && ['json', 'lrc', 'srt'].includes(extension)) {
      if (file.size > 10 * 1048576) throw new Error('字幕或项目文件不能超过 10 MB。');
      const text = await file.text();
      if (extension === 'json') { await activate(parseProject(text)); changed(); }
      else if (audio) {
        const project = newProject();
        project.lines = extension === 'lrc' ? parseLrc(text) : parseSrt(text);
        project.name = audio.name.replace(/\.[^.]+$/, '');
        attachAudio(project, audio);
        await activate(project); changed();
        notify(`已关联 ${audio.name}，并导入 ${project.lines.length} 句字幕。`);
        return;
      } else {
        const lines = extension === 'lrc' ? parseLrc(text, duration()) : parseSrt(text);
        resetFilters();
        checkpoint(); state.project.lines = lines; state.selected = lines[0]?.id; state.project.qualityChecks = []; state.project.pendingResult = null;
        if (!state.project.audioMeta) { state.project.name = file.name.replace(/\.[^.]+$/, ''); $('#project-name').value = state.project.name; }
        renderRows(); renderSelection(); renderReviews(); renderPending(); playerInfo(); changed();
      }
    } else {
      if (!isAudioFile(file)) throw new Error('请选择音频、LRC、SRT 或 Kiko JSON 文件。');
      if (!relink && (state.project.lines.length || state.project.audioMeta)) await activate(newProject());
      attachAudio(state.project, file);
      if (!relink) { state.project.name = file.name.replace(/\.[^.]+$/, ''); $('#project-name').value = state.project.name; }
      bindAudio(); renderRows(); changed();
    }
    if (['lrc', 'srt'].includes(extension)) notify(`已导入 ${state.project.lines.length} 句字幕，可撤销。`);
    else if (extension === 'json') notify('项目已恢复。关联原音频后即可回听。');
    else notify(`已关联音频：${file.name}`);
  } catch (error) { notify(`导入失败：${error.message}`); }
  finally { state.importing = false; }
}
function download(text, name, type) {
  const url = URL.createObjectURL(new Blob([text], { type })); const anchor = document.createElement('a'); anchor.href = url; anchor.download = name; anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 30000);
}
function filename() { return (state.project.name || 'kiko').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_'); }
function backup() { download(JSON.stringify(portableProject(state.project), null, 2), `${filename()}.kiko.json`, 'application/json;charset=utf-8'); notify('项目备份已下载。备份不含音频，请保留原音频文件。'); }
function mutate(change) { checkpoint(); change(); renderRows(); renderSelection(); playerInfo(); changed(); }
function manual(item) { item.words = []; item.timestampType = 'manual'; item.reviewed = false; }
function restore(direction) {
  const snapshot = state.history[direction](state.project.lines, state.selected, historyContext());
  if (!snapshot) return;
  state.project.lines = snapshot.lines; state.selected = snapshot.selected; state.editGroup = null;
  Object.assign(state.project, snapshot.context);
  renderRows(); renderSelection(); renderReviews(); renderPending(); playerInfo(); changed();
}
function setTime(field, value) {
  const item = selected(); if (!item) return;
  try {
    const time = typeof value === 'number' ? value : parseTime(value);
    if (!Number.isFinite(time) || time < 0 || (field === 'start' ? time > item.end : time < item.start)) throw new Error('开始时间应不晚于结束时间。');
    checkpoint(); item[field] = time; manual(item);
    renderRows();
    if (state.selected === item.id) {
      $('#start').value = formatTime(item.start); $('#end').value = formatTime(item.end); $('#reviewed').checked = false;
    }
    playerInfo(); changed();
  } catch (error) { notify(error.message); $('#start').value = formatTime(item.start); $('#end').value = formatTime(item.end); }
}
function applyResult(result) {
  checkpoint(); state.project.lines = result.lines; state.project.qualityChecks = result.qualityChecks; state.project.pendingResult = null;
  state.selected = result.lines[0]?.id || null; renderRows(); renderSelection(); renderReviews(); renderPending(); playerInfo(); changed();
}
async function recognize() {
  if (state.job || state.translationJob || !state.online || !state.project.audioBlob || state.importing) return;
  if (state.project.pendingResult) return notify('请先选择采用或保留当前待处理的识别结果。');
  const original = JSON.stringify(state.project.lines); const controller = new AbortController(); const job = { controller, started: Date.now() }; state.job = job;
  const settings = { ...state.project.settings }; const capability = state.engine.models?.find((model) => model.id === settings.model);
  const body = new FormData(); body.append('audio', state.project.audioBlob, state.project.audioMeta.name);
  body.append('model_size', settings.model); body.append('profile', settings.profile); body.append('search', capability?.search === false ? 'standard' : settings.searchMode);
  body.append('hotwords', capability?.hotwords === false ? '' : settings.hotwords);
  if (settings.profile === 'longform_verified') body.append('verification_strategy', settings.verificationStrategy);
  renderModels();
  try {
    const response = await fetch(`${apiUrl}/transcribe`, { method: 'POST', body, signal: controller.signal });
    if (!response.ok) throw new Error((await response.text()).slice(0, 1000));
    const data = await response.json();
    if (state.job !== job || controller.signal.aborted) return;
    const result = { lines: validateLines(data.segments.map((segment) => ({ id: uid(), start: segment.startMs / 1000, end: segment.endMs / 1000, text: segment.text, words: segment.words || [], timestampType: segment.timestamp_type || data.timestamp_type, recognition: { sourceText: segment.text, model: settings.model, confidence: segment.confidence, kind: data.engine === 'faster-whisper' ? 'avg_logprob' : 'unknown' } }))), qualityChecks: data.quality_checks || [] };
    if (state.project.lines.length || JSON.stringify(state.project.lines) !== original) { state.project.pendingResult = result; renderPending(); changed(); }
    else applyResult(result);
    $('#job-status').textContent = result.lines.length ? `识别完成，共 ${result.lines.length} 句。请回听校对，片段时间不一定代表逐词时间。` : '未检测到可识别的语音。可以撤销以恢复原文字。';
  } catch (error) {
    if (state.job === job) $('#job-status').textContent = error.name === 'AbortError' ? '已停止等待；服务器可能仍在处理此音频。' : `识别失败：${error.message}`;
  } finally { if (state.job === job) { state.job = null; renderModels(); } }
}
async function checkEngine() {
  try {
    const response = await fetch(`${apiUrl}/health`, { signal: AbortSignal.timeout(4000) }); if (!response.ok) throw new Error();
    const data = await response.json(); const changed = JSON.stringify(data) !== state.renderedModels;
    state.online = !!data.ok; state.engine = data;
    if (changed && !$('#model-controls').contains(document.activeElement)) renderModels(); else jobUi();
    await checkModelStatus();
  } catch { state.online = false; jobUi(); }
}
async function checkModelStatus() {
  try {
    const response = await fetch(`${apiUrl}/models`, { signal: AbortSignal.timeout(4000) });
    if (!response.ok) return;
    const data = await response.json();
    if (!Array.isArray(data.models)) return;
    state.translationStatus = data.translation || null; translationUi();
    const markup = data.models.map((model) => {
      const engine = state.engine?.models?.find((item) => item.id === model.id);
      const status = ({ ready: '文件已就绪', downloading: '正在下载，请稍候…', error: '下载失败', missing: '尚未下载' })[model.state] || '待检查';
      return `<div class="model-download"><b>${escape(engine?.label || model.id)}</b><span>${escape(status)}</span>${engine?.available === false ? `<p class="muted">${escape(engine.error)}</p>` : `<button class="ghost" data-prepare="${escape(model.id)}" ${model.state === 'downloading' ? 'disabled' : ''}>${model.state === 'ready' ? '检查 / 补齐文件' : model.state === 'error' ? '重试下载' : '下载模型'}</button>`}${model.error ? `<p class="muted">${escape(model.error)}</p>` : ''}<a href="${escape(model.source_url)}" target="_blank" rel="noreferrer">模型来源与许可</a></div>`;
    }).join('');
    if ($('#model-downloads').innerHTML !== markup) $('#model-downloads').innerHTML = markup;
    $('#model-path').textContent = `模型目录：${data.cache_dir}。日志：${data.data_dir}/logs。下载端点：${data.endpoint}。`;
  } catch { /* Older APIs can still transcribe without model management. */ }
}
async function prepareModel(modelId) {
  try {
    const response = await fetch(`${apiUrl}/models/${encodeURIComponent(modelId)}/prepare`, { method: 'POST', signal: AbortSignal.timeout(5000) });
    if (!response.ok) { const data = await response.json(); throw new Error(data.detail || '无法开始下载。'); }
    await checkModelStatus();
    notify('模型准备已在后台开始，完成后可离线识别。');
  } catch (error) { notify(error.message); }
}
async function prepareTranslationModel() {
  try {
    const response = await fetch(`${apiUrl}/translation/models/${encodeURIComponent(state.project.settings.translationModel)}/prepare`, { method: 'POST', signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error((await response.json()).detail || '无法开始下载。');
    await checkModelStatus(); notify('翻译模型正在本机后台下载，完成后可离线使用。');
  } catch (error) { notify(error.message); }
}
async function translateLines(currentOnly = false) {
  if (state.job || state.translationJob || !state.online || state.importing) return;
  const { source, target, model, glossary, recipe } = translationOptions(state.project.settings);
  if (source === target) return notify('原文与译文语言不能相同。');
  const advanced = model === 'sakura-galtransl-7b-v3.7';
  if (advanced && (source !== 'ja' || target !== 'zh')) return notify('Sakura 仅支持日语 → 简体中文，其他方向请选择 M2M100。');
  const documentLines = structuredClone(state.project.lines);
  const indexed = translationDocument(documentLines);
  const originals = structuredClone((currentOnly ? [selected()].filter(Boolean) : state.project.lines).filter((item) => item.text.trim() && (currentOnly || !translationCurrent(item, source, target, model, recipe, indexed))));
  if (!originals.length) return notify('没有需要翻译的句子。可选择一句后点击“重译当前句”。');
  const projectId = state.project.id; const controller = new AbortController();
  const job = { controller }; state.translationJob = job; jobUi();
  const batches = translationBatches(documentLines, originals, advanced);
  let done = 0; let applied = 0; let skipped = 0; let warningCount = 0;
  try {
    for (const batch of batches) {
      if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      $('#translation-job-status').textContent = `正在翻译 ${done + 1}–${done + batch.length} / ${originals.length} 句 · 已保存 ${applied} 句；每批完成自动保存。`;
      const snapshot = structuredClone(state.project.lines);
      const live = new Map(snapshot.map((item) => [item.id, item]));
      if (batch.some((item) => live.get(item.id)?.text !== item.text || JSON.stringify(live.get(item.id)?.translation) !== JSON.stringify(item.translation))) { skipped += batch.length; done += batch.length; continue; }
      const context = advanced ? translationContext(snapshot, batch, [], source, target, model, recipe) : {};
      const provenance = advanced ? translationProvenance(snapshot, batch, context) : undefined;
      const response = await fetch(`${apiUrl}/translate`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, source, target, lines: batch.map(({ id, text }) => ({ id, text })), ...context, glossary, refresh: currentOnly }), signal: controller.signal });
      if (!response.ok) { const data = await response.json(); throw new Error(typeof data.detail === 'string' ? data.detail : '请求无效，请检查句子长度及语言设置。'); }
      const data = await response.json();
      if (controller.signal.aborted || state.translationJob !== job || state.project.id !== projectId) return;
      if (!Array.isArray(data.lines) || data.lines.length !== batch.length || data.lines.some((item, index) =>
        item.id !== batch[index].id || item.text !== batch[index].text || typeof item.translation !== 'string' || !item.translation.trim())) throw new Error('服务返回的译文与原句不匹配，未应用结果。');
      const options = translationOptions(state.project.settings);
      const settingsMatch = options.source === source && options.target === target && options.recipe === recipe;
      const valid = settingsMatch && (!advanced || translationContextCurrent(provenance, state.project.lines));
      const results = valid ? data.lines.map((item) => ({ ...item, ...(provenance ? { context: provenance } : {}) })) : [];
      const result = applyTranslations(state.project.lines, batch, results, source, target, model, recipe);
      if (result.applied) {
        checkpoint(); state.project.lines = result.lines; renderCompletedRows(); changed();
        // Commit completed work before requesting the next expensive batch. Stop on
        // storage failure so the user can back up the in-memory draft immediately.
        await saver.flush();
        applied += result.applied;
      }
      warningCount += results.filter((item) => item.warnings?.length).length;
      skipped += batch.length - result.applied; done += batch.length;
    }
    $('#translation-job-status').textContent = `已翻译并保存 ${applied} 句，每批可撤销。${warningCount ? `${warningCount} 句有数字 / 术语等提示，请校对。` : ''}${skipped ? `跳过 ${skipped} 句已修改或删除的原文 / 译文或上下文，请再次翻译。` : '请校对译文后导出。'}`;
  } catch (error) {
    $('#translation-job-status').textContent = `${error.name === 'AbortError' ? '已停止等待；服务器可能仍在处理当前批次。' : `翻译暂停：${error.message}。`} 已保存 ${applied} 句，已有译文和修改保留。${state.save === 'error' ? '请先备份项目或重试保存。' : '再次点击批量翻译将继续未完成的句子。'}`;
  } finally { if (state.translationJob === job) { state.translationJob = null; jobUi(); } }
}
async function action(name) {
  if ($('#app').inert) return;
  switch (name) {
    case 'review-source': case 'review-translation': case 'review-timing': case 'review-all': {
      const stage = name === 'review-all' ? '' : name.slice(7);
      const audit = projectAudit(state.project);
      const ids = audit.entries.filter((entry) => entry.issues.some((issue) => issue.stage === stage)).map((entry) => entry.id);
      const next = state.qualityFilter === stage ? ids[(ids.indexOf(state.selected) + 1) % ids.length] : ids[0];
      resetFilters(); state.qualityFilter = stage;
      if (next) { state.selected = next; state.limit = Math.max(200, ids.indexOf(next) + 1); }
      else if (!stage) state.selected ||= state.project.lines[0]?.id;
      renderRows(); renderSelection();
      if (next) revealSelected();
      if (stage && !ids.length) notify('此阶段暂时没有待处理提示。');
      break;
    }
    case 'quick-model': if (!state.job) { Object.assign(state.project.settings, { model: 'small', profile: 'standard' }); renderModels(); changed(); } break;
    case 'new': if (!state.importing) { state.importing = true; try { if (await leaveCurrent()) await activate(newProject()); } finally { state.importing = false; } } break;
    case 'import': case 'relink': case 'import-subtitles': {
      const picker = $('#file');
      picker.dataset.relink = name === 'relink' ? 'true' : '';
      picker.multiple = name === 'import';
      picker.accept = name === 'relink' ? audioAccept : name === 'import-subtitles' ? '.lrc,.srt' : importAccept;
      picker.click(); break;
    }
    case 'save': try { changed(); await saver.flush(); notify('项目已保存在本机。'); } catch { notify('保存失败，请下载 JSON 备份并保留原音频。'); } break;
    case 'backup': backup(); break;
    case 'export': if (!state.project.lines.length) return notify('还没有可导出的文字。'); { const format = $('#export-format').value; const settings = state.project.settings; const mode = $('#export-content').value || 'original'; const recipe = mode === 'original' ? undefined : translationRecipe(settings.translationModel, settings.translationModel === 'sakura-galtransl-7b-v3.7' ? parseGlossary(settings.translationGlossary) : []); download(exportCaptions(state.project.lines, format, { mode, source: settings.translationSource, target: settings.translationTarget, model: settings.translationModel, recipe }), `${filename()}.${format}`, 'text/plain;charset=utf-8'); } break;
    case 'play': state.audition = null; await play(); break;
    case 'back': state.audition = null; seek(state.current - 5); break;
    case 'forward': state.audition = null; seek(state.current + 5); break;
    case 'audition': await audition(); break;
    case 'undo': restore('undo'); break;
    case 'redo': restore('redo'); break;
    case 'more': state.limit += 200; renderRows(); break;
    case 'add': {
      resetFilters();
      mutate(() => {
        const at = state.project.lines.at(-1)?.end || 0;
        const item = line(at, at + 3);
        state.project.lines.push(item); state.selected = item.id; state.limit = state.project.lines.length;
      });
      revealSelected('[data-text]'); break;
    }
    case 'delete': if (selected()) mutate(() => { const index = state.project.lines.findIndex((item) => item.id === state.selected); state.project.lines.splice(index, 1); state.selected = state.project.lines[Math.min(index, state.project.lines.length - 1)]?.id; }); break;
    case 'set-start': setTime('start', state.current); break;
    case 'set-end': setTime('end', state.current); break;
    case 'split': if (selected()) { const parts = splitLine(selected(), state.current, state.caret); mutate(() => { const index = state.project.lines.findIndex((item) => item.id === state.selected); state.project.lines.splice(index, 1, ...parts); state.selected = parts[0].id; }); } break;
    case 'merge': { const index = state.project.lines.findIndex((item) => item.id === state.selected); if (index < 0 || !state.project.lines[index + 1]) return notify('当前句后面没有可合并的片段。'); mutate(() => { const merged = mergeLines(state.project.lines[index], state.project.lines[index + 1]); state.project.lines.splice(index, 2, merged); state.selected = merged.id; }); break; }
    case 'replace': { const result = replaceAll(state.project.lines, $('#search').value, $('#replacement').value); if (!result.count) return notify('没有找到可替换的文字。'); mutate(() => { state.project.lines = result.lines; }); notify(`已替换 ${result.count} 处，可撤销。`); break; }
    case 'recognize': await recognize(); break;
    case 'translation-download': await prepareTranslationModel(); break;
    case 'translate': await translateLines(); break;
    case 'translate-selected': await translateLines(true); break;
    case 'translation-manual': if (selected() && !selected().translation) { checkpoint(); selected().translation = { text: '', sourceText: selected().text, source: state.project.settings.translationSource, target: state.project.settings.translationTarget, model: 'manual', edited: true }; renderRows(); changed(); } break;
    case 'translation-stop': state.translationJob?.controller.abort(); break;
    case 'stop': state.job?.controller.abort(); break;
    case 'apply-result': if (state.project.pendingResult) applyResult(state.project.pendingResult); break;
    case 'discard-result': state.project.pendingResult = null; renderPending(); changed(); break;
    case 'recommend': { const recommendation = state.engine?.recommended_longform; if (!recommendation || !state.engine.model_ids.includes(recommendation.model)) return; Object.assign(state.project.settings, { model: recommendation.model, profile: recommendation.profile, searchMode: 'standard', verificationStrategy: recommendation.verification_strategy || 'cross_model' }); renderModels(); changed(); notify(recommendation.reason || '已选择实测推荐配置。'); break; }
  }
}
document.addEventListener('click', async (event) => {
  try {
    const prepare = event.target.closest('[data-prepare]'); if (prepare) { if (!$('#app').inert) await prepareModel(prepare.dataset.prepare); return; }
    const button = event.target.closest('[data-action]'); if (button) { await action(button.dataset.action); return; }
    const project = event.target.closest('[data-project]');
    if (project) {
      if (state.importing) return;
      state.importing = true;
      try { if (await leaveCurrent()) { const saved = await getProject(project.dataset.project); if (saved) await activate(saved); } }
      finally { state.importing = false; }
      return;
    }
    const listen = event.target.closest('[data-listen]'); if (listen) { select(listen.dataset.listen); await audition(); return; }
    const review = event.target.closest('[data-review]'); if (review) { seek(Number(review.dataset.review)); if (state.audio?.paused) await play(); return; }
    const row = event.target.closest('[data-id]'); if (row) select(row.dataset.id);
  } catch (error) { notify(error.message); }
});
document.addEventListener('focusin', (event) => { if (event.target.dataset.text || event.target.dataset.translation) select(event.target.dataset.text || event.target.dataset.translation); });
document.addEventListener('focusout', (event) => {
  if (event.target.dataset.text || event.target.dataset.translation || ['start', 'end'].includes(event.target.id)) {
    state.editGroup = null;
    if (state.deferredRows) setTimeout(() => { if (state.deferredRows) renderCompletedRows(); }, 0);
  }
});
document.addEventListener('input', (event) => {
  const target = event.target;
  if (target.matches('[data-text]')) {
    const item = state.project.lines.find((entry) => entry.id === target.dataset.text); if (!item) return;
    if (state.editGroup !== item.id) { checkpoint(); state.editGroup = item.id; }
    item.text = target.value; manual(item); state.caret = target.selectionStart;
    target.closest('.line-body').querySelector('.line-meta').textContent = '待校对 · 手动编辑';
    const status = [...document.querySelectorAll('[data-translation-status]')].find((entry) => entry.dataset.translationStatus === item.id); if (status && item.translation) status.textContent = translationCurrent(item) ? '' : '· 原文已修改，请重译';
    const checkbox = $('#reviewed'); if (checkbox) checkbox.checked = false;
    changed();
  } else if (target.dataset.translation) {
    const item = state.project.lines.find((entry) => entry.id === target.dataset.translation); if (!item?.translation) return;
    const group = `translation:${item.id}`; if (state.editGroup !== group) { checkpoint(); state.editGroup = group; }
    item.translation.text = target.value; item.translation.sourceText = item.text;
    item.translation.edited = true; item.translation.reviewed = false; item.translation.warnings = [];
    const checkbox = $('#translation-reviewed'); if (checkbox) checkbox.checked = false;
    const status = [...document.querySelectorAll('[data-translation-status]')].find((entry) => entry.dataset.translationStatus === item.id); if (status) status.textContent = '';
    changed();
  } else if (target.id === 'search') { state.query = target.value; state.limit = 200; renderRows(); }
  else if (target.id === 'project-name') { state.project.name = target.value || '未命名项目'; changed(); }
  else if (target.id === 'hotwords') { state.project.settings.hotwords = target.value; changed(); }
  else if (target.id === 'translation-glossary') { state.project.settings.translationGlossary = target.value; changed(); }
  else if (target.id === 'seek') { state.audition = null; seek(target.value); }
  else if (target.id === 'volume' && state.audio) state.audio.volume = Number(target.value);
});
document.addEventListener('keyup', (event) => { if (event.target.matches('[data-text]')) state.caret = event.target.selectionStart; });
document.addEventListener('mouseup', (event) => { if (event.target.matches('[data-text]')) state.caret = event.target.selectionStart; });
document.addEventListener('change', async (event) => {
  const target = event.target;
  if (target.id === 'file') { const files = [...target.files]; target.value = ''; await importFiles(files, target.dataset.relink === 'true'); }
  else if (target.id === 'unreviewed') { state.onlyUnreviewed = target.checked; renderRows(); }
  else if (target.id === 'translation-reviewed' && selected()?.translation) {
    const item = selected(); const options = { source: state.project.settings.translationSource, target: state.project.settings.translationTarget };
    if (target.checked && (!item.translation.text.trim() || item.translation.source !== options.source || item.translation.target !== options.target)) { target.checked = false; return notify('请先填写译文，并选择与该译文一致的语言方向。'); }
    mutate(() => {
      item.translation.reviewed = target.checked;
      if (target.checked) {
        item.translation.sourceText = item.text; item.translation.edited = true; item.translation.warnings = [];
        item.translation.context = translationProvenance(state.project.lines, [item], {});
      }
    });
  }
  else if (target.id === 'reviewed' && selected()) mutate(() => { selected().reviewed = target.checked; });
  else if (['start', 'end'].includes(target.id)) setTime(target.id, target.value);
  else if (target.id === 'speed' && state.audio) state.audio.playbackRate = Number(target.value);
  else if (['translation-source', 'translation-target', 'translation-model'].includes(target.id)) {
    if (state.translationJob) return;
    const key = ({ 'translation-source': 'translationSource', 'translation-target': 'translationTarget', 'translation-model': 'translationModel' })[target.id];
    state.project.settings[key] = target.value;
    if ((state.project.settings.translationSource !== 'ja' || state.project.settings.translationTarget !== 'zh') && state.project.settings.translationModel === 'sakura-galtransl-7b-v3.7') state.project.settings.translationModel = 'm2m100-418m-int8';
    translationUi(); changed();
  }
  else {
    const key = ({ model: 'model', profile: 'profile', 'search-mode': 'searchMode', verification: 'verificationStrategy' })[target.id];
    if (key) { state.project.settings[key] = target.value; if (key === 'model' || key === 'profile') renderModels(); changed(); }
  }
});
document.addEventListener('keydown', (event) => {
  if (event.isComposing || event.keyCode === 229) return;
  const editing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName); const mod = event.ctrlKey || event.metaKey; const key = event.key.toLowerCase();
  let command;
  if (mod && key === 's') command = 'save';
  else if (mod && key === 'o') command = 'import';
  else if (mod && key === 'z' && (!editing || event.target.dataset.text || event.target.dataset.translation)) command = event.shiftKey ? 'redo' : 'undo';
  else if (mod && key === 'y' && (!editing || event.target.dataset.text || event.target.dataset.translation)) command = 'redo';
  else if (event.altKey && event.key === 'Enter') command = 'audition';
  else if (event.code === 'Space' && !editing && !['BUTTON', 'SUMMARY', 'A'].includes(event.target.tagName)) command = 'play';
  else if (event.altKey && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
    event.preventDefault();
    const lines = visibleLines();
    const index = lines.findIndex((item) => item.id === state.selected) + (event.key === 'ArrowUp' ? -1 : 1);
    const next = lines[index];
    if (next) {
      if (index >= state.limit) { state.limit = index + 1; renderRows(); }
      select(next.id);
      revealSelected(event.target.dataset.translation ? '[data-translation]' : '[data-text]');
      seek(next.start);
    }
    return;
  }
  if (command) { event.preventDefault(); action(command).catch((error) => notify(error.message)); }
  if (event.key === 'Escape') { state.audio?.pause(); state.audition = null; }
});
let dragDepth = 0;
document.addEventListener('dragenter', (event) => { if ([...event.dataTransfer.types].includes('Files')) { event.preventDefault(); dragDepth++; $('#drop-overlay').hidden = false; } });
document.addEventListener('dragover', (event) => { if ([...event.dataTransfer.types].includes('Files')) event.preventDefault(); });
document.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#drop-overlay').hidden = true; } });
document.addEventListener('drop', (event) => { if (![...event.dataTransfer.types].includes('Files')) return; event.preventDefault(); dragDepth = 0; $('#drop-overlay').hidden = true; importFiles([...event.dataTransfer.files]); });
window.addEventListener('beforeunload', (event) => { if (saver.pending || saver.running || state.job || state.translationJob) { event.preventDefault(); event.returnValue = ''; } });
document.addEventListener('visibilitychange', () => { if (document.hidden) saver.flush().catch(() => {}); });
async function initialize() {
  // One editor per browser origin prevents two tabs from overwriting drafts.
  if (globalThis.navigator?.locks) {
    const acquired = await new Promise((resolve) => {
      navigator.locks.request('kiko-workspace-editor', { ifAvailable: true }, async (lock) => {
        resolve(!!lock);
        if (lock) await new Promise(() => {});
      }).catch(() => resolve(true));
    });
    if (!acquired) {
      $('#save-status').textContent = '另一个标签页正在编辑';
      $('#notice').textContent = 'Kiko 已在另一个标签页打开。请继续使用该页面，或关闭它后刷新此页。';
      $('#notice').hidden = false;
      return;
    }
  }
  try { const id = await getActiveProject(); const project = id && await getProject(id); if (project) state.project = project; } catch { notify('浏览器本地存储不可用，请使用项目备份保留修改。'); }
  renderProject(); $('#app').inert = false; await checkEngine();
}
initialize().then(() => { if (!$('#app').inert) { setInterval(checkEngine, 8000); setInterval(() => { if (state.job) jobUi(); }, 1000); } });
