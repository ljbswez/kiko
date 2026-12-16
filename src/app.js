import './styles.css';
import { studioMarkup, studioMenu, videoMarkup, createStudio } from './studio.js';
import { packProject, unpackProject, transcribeMedia, transcript } from './production.js';
import { timelineMarkup, createTimeline } from './timeline.js';
import { decodeTrack, clipWav, clipCandidate, sameTarget } from './audio.js';
import { normalizeOutput, protectedTranslation, newProject, line, parseTime, formatTime, importCaptions, exportCaptions, portableProject, parseProject, splitLine, mergeLines, replaceAll, History, translationCurrent, applyTranslations, parseGlossary, translationRecipe, translationContext, translationProvenance, translationContextCurrent, translationDocument } from './editor.js';
import { projectAudit, translationOptions, translationBatches } from './workflow.js';
import { SaveQueue, saveProject, getProject, listProjects, getActiveProject, setActiveProject } from './storage.js';

const apiUrl = (import.meta.env.VITE_KIKO_API_URL || '').replace(/\/$/, '');
const $ = (selector) => document.querySelector(selector);
const escape = (text) => String(text ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const state = { project: newProject(), history: new History(), selected: null, query: '', onlyUnreviewed: false, qualityFilter: '', deferredRows: false, limit: 200,
  engine: null, online: false, audio: null, url: '', current: 0, job: null, translationJob: null, translationStatus: null, editGroup: null, caret: null, audition: null, active: null, save: 'idle', importing: false };
let noticeTimer;
const audioAccept = 'audio/*,video/*,.mov,.m4v,.mkv,.ogv,.wav,.mp3,.m4a,.flac,.ogg,.opus,.aac,.mp4,.webm,.wma,.aiff';
const importAccept = audioAccept + ',.lrc,.srt,.ass,.vtt,.json,.kiko';

$('#app').innerHTML = `
<div class="app-shell">
  <aside class="sidebar">
    <div class="brand"><div class="brand-mark">k</div><div><strong>KIKO <small>1.0.0</small></strong><span>LOCAL SUBTITLE WORKSPACE</span></div></div>
    <button class="new-project" data-action="new"><span>＋</span>新建项目</button>
    <div class="project-list"><div class="eyebrow">最近项目 · 本机</div><div id="recent"><p class="muted">正在读取…</p></div></div>
    <div class="side-bottom"><p class="muted">媒体与文字保存在当前工作台。清除网站数据会删除本地项目，请定期备份。</p><button class="ghost" data-action="backup">备份项目 JSON</button></div>
  </aside>
  <main class="main">
    <header class="topbar"><nav class="workspace-nav" aria-label="工作台导航"><a href="#editor">字幕编辑</a><a href="#recognition">语音识别</a><a href="#translation">翻译</a>${studioMenu}</nav><div class="top-actions"><span id="save-status" role="status">尚未保存</span><button class="ghost" data-action="save">立即保存</button><button class="ghost" data-action="project-file" title="保存字幕、设置及关联的媒体文件">另存 .kiko</button><button class="ghost" data-action="backup">项目备份</button></div></header>
    <div class="workspace">
      <div class="title-row"><div><div class="eyebrow">日语字幕工作台</div><label class="sr-only" for="project-name">项目名称</label><input id="project-name" class="project-name" maxlength="200" placeholder="未命名项目"><p>导入音视频或字幕，在本机制作日语原文和译文。</p></div><div class="title-actions"><button class="ghost" id="import-project" data-action="import">导入文件</button><div class="export-tools" role="group" aria-label="字幕导出"><select id="export-content" aria-label="导出内容"><option value="original">原文</option><option value="translated">仅译文</option><option value="bilingual">双语（原文 + 译文）</option></select><select id="export-format" aria-label="导出格式"><option value="lrc">LRC 歌词</option><option value="srt">SRT 字幕</option><option value="ass">ASS 样式字幕</option><option value="vtt">WebVTT 字幕</option><option value="txt">纯文本 TXT</option></select><button id="export" class="ghost" data-action="export">导出</button></div></div></div>
      <section class="task-card" aria-label="字幕制作">
        <div class="task-main">
          <div class="task-copy"><b id="task-heading"></b><p id="task-info"></p></div>
          <div class="task-buttons">
            <button class="ghost" data-action="demo" id="demo">体验示例字幕</button>
            <button class="ghost" data-action="prepare-task" id="prepare-task" hidden>准备模型</button>
            <button class="primary" data-action="process" id="process">一键生成</button>
            <button class="ghost" data-action="task-stop" id="task-stop" hidden>停止等待</button>
          </div>
        </div>
        <p id="task-status" role="status" hidden></p>
      </section>
      <div id="storage-error" class="banner error" hidden>本地保存失败。请先下载项目备份，并保留原音频。<button data-action="backup">下载备份</button><button data-action="save">重试保存</button></div>
      <div id="pending" class="banner" hidden></div>
      <section class="quality-card" aria-label="项目质量与处理进度"><div><b id="quality-heading">校对进度</b><p id="quality-summary" role="status">导入音视频或字幕后开始检查。</p></div><div class="quality-actions"><button class="ghost" data-action="review-blocked" id="review-blocked" hidden>定位缺译</button><button class="ghost" data-action="review-difficult"></button><button class="ghost" data-action="review-source">核对原文</button><button class="ghost" data-action="review-translation">复核译文</button><button class="ghost" data-action="review-timing">检查时间</button><button class="ghost" data-action="review-all">显示全部</button></div><p id="quality-detail" class="muted">提示帮助定位问题，不代表模型已经判断语义正确。</p></section>
      <section class="player-card" aria-label="音频播放器">
        <div class="player-head"><div class="track-meta"><div class="cover">♫</div><div><b id="audio-name">尚未关联音频</b><span id="audio-info">支持音频、LRC、SRT 和 Kiko JSON 项目</span></div></div><button class="ghost" data-action="relink">关联 / 更换音频</button></div>
        <p id="audio-message" class="muted"></p>
        ${videoMarkup}
        ${timelineMarkup}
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
          <section id="translation" tabindex="-1" class="recognition-card translation-card" aria-label="本地翻译"><h2>本地翻译</h2><label for="translation-model">翻译模型</label><select id="translation-model"></select><p id="translation-description" class="muted"></p><label for="translation-source">原文语言</label><select id="translation-source"><option value="ja">日语</option><option value="zh">中文</option><option value="en">英语</option><option value="ko">韩语</option></select><label for="translation-target">译文语言</label><select id="translation-target"><option value="zh">中文</option><option value="en">英语</option><option value="ja">日语</option><option value="ko">韩语</option></select><label for="translation-glossary">术语表（每行 日文=中文 #备注）</label><textarea id="translation-glossary" rows="4" maxlength="12000" placeholder="美咲=美咲 #女角色名&#10;先輩=前辈"></textarea><p class="muted">Sakura 自动参考前后各三句；原文越准确，译文越可靠。识别后建议先校对人名和否定句。</p><p id="translation-model-status" class="recognition-note" role="status">正在连接…</p><button id="translation-download" class="ghost" data-action="translation-download">下载翻译模型</button><button id="translate" class="recognize" data-action="translate">补译 / 更新机器译文</button><button id="translate-selected" class="ghost" data-action="translate-selected">重译当前句</button><button class="ghost" data-action="translation-manual">为当前句添加手工译文</button><p class="muted">批量翻译会保留人工译文。原文或上下文有变化时，请核对后确认或单独重译。</p><button id="translation-stop" class="ghost" data-action="translation-stop" hidden>停止等待翻译</button><p id="translation-job-status" class="recognition-note" role="status"></p><p class="privacy">文字仅在本机翻译；模型下载完成后可离线使用。应用不添加 NSFW 关键词过滤。译文可能误译、漏译，请逐句校对。</p><a id="translation-source-link" href="https://huggingface.co/SakuraLLM/Sakura-GalTransl-7B-v3.7" target="_blank" rel="noreferrer">模型来源与许可</a></section>
          <details class="edit-section" id="model-manager"><summary>模型管理与首次下载</summary><p class="muted">首次使用建议 Small 快速体验。权重按需下载，完成后可离线使用。Qwen 会同时准备强制对齐模型；跨模型复核还需要 Large v3。</p><button class="ghost" data-action="quick-model">选择 Small 快速体验</button><div id="model-downloads" aria-live="polite">连接服务后可查看模型状态。</div><p id="model-path" class="muted"></p></details>
          <div id="reviews" class="edit-section"></div>
          <details class="edit-section"><summary>快捷键与文件说明</summary><p class="muted">空格：播放 / 暂停（输入框外）<br>Alt + Enter：回听当前句<br>Alt + ↑ / ↓：上一个 / 下一个可见片段<br>Ctrl + Z / Shift + Z：撤销 / 重做<br>Alt + R：局部重新识别<br>Alt + D：下一条疑难<br>Ctrl + Shift + S：另存 .kiko 项目<br>Ctrl + S：保存项目<br>Ctrl + O：导入文件</p><p class="muted">可以同时选择或拖入一份音视频和一份 LRC / SRT / ASS / VTT 字幕。JSON 备份包含文字、时间和设置；重新导入后请关联原音频。</p></details>
        </aside>
      </div>
    </div>
  </main>
</div>${studioMarkup}<input id="file" type="file" multiple hidden accept="${importAccept}"><div id="notice" role="status" hidden></div><div id="drop-overlay" hidden>松开以导入文件</div>`;
$('#app').inert = true;
const timeline = createTimeline({ $, state, selected, duration, commit: setTime, checkPlaybackEnd, preview: (time) => studio.preview(time, true),
  jump(time, id) {
    state.audition = null;
    if (id) {
      if (!visibleLines().some((item) => item.id === id)) resetFilters();
      state.selected = id; state.caret = null; state.editGroup = null;
      state.limit = Math.max(state.limit, visibleLines().findIndex((item) => item.id === id) + 1);
      renderRows(); renderSelection();
    }
    seek(time, true);
  },
});

const studio = createStudio({ $, state, apiUrl, escape, selected, changed, renderModels, download, attachAudio,
  saveBatch: (project) => saveProject(project, false), refreshRecent, prepareTranslationModel, notify, clipUi,
  selectLine(id) {
    resetFilters();
    state.selected = id;
    state.limit = Math.max(200, state.project.lines.findIndex((row) => row.id === id) + 1);
    renderRows(); renderSelection(); revealSelected('[data-translation]');
  },
});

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
  $('#counts').textContent = `${lines.length} 句 · ${lines.filter((item) => item.reviewed).length} 句原文已确认`;
  $('#undo').disabled = !state.history.past.length; $('#redo').disabled = !state.history.future.length;
  $('#export').disabled = !lines.length;
  $('.search-tools').hidden = !lines.length;
  $('.quality-card').hidden = !lines.length;
  renderQuality();
  translationUi();
}
function renderQuality() {
  const audit = projectAudit(state.project); state.audit = audit;
  const showTranslations = state.project.settings.exportContent !== 'original';
  const blocked = showTranslations ? audit.blockers.length : 0;
  $('#quality-heading').textContent = blocked ? '导出前需处理 ' + blocked + ' 句' : outputName() + ' · 可导出';
  $('#review-blocked').hidden = !blocked;
  $('#review-blocked').textContent = '定位待处理句';
  $('[data-action="review-translation"]').hidden = !showTranslations;
  $('#quality-summary').textContent = [audit.total + ' 句', '原文待确认 ' + audit.sourcePending,
    showTranslations && '译文待复核或补译 ' + audit.translationPending, '时间待核对 ' + audit.timingPending].filter(Boolean).join(' · ');
  if (showTranslations && audit.settingsError) $('#quality-heading').textContent = '请检查翻译设置';
  const difficult = $('[data-action="review-difficult"]');
  difficult.textContent = (state.qualityFilter === 'difficult' ? '下一条疑难' : '定位疑难') + ' · ' + audit.difficult.length;
  difficult.disabled = !audit.difficult.length;
  if (state.qualityFilter === 'difficult' && !audit.difficult.length && state.project.lines.length) {
    $('#quality-summary').textContent += ' · 疑难已清零，可显示全部';
  }
  const stages = { difficult: '疑难', source: '原文', translation: '译文', timing: '时间', blocked: '导出' };
  if (state.qualityFilter) $('#quality-summary').textContent += ` · 当前只看${stages[state.qualityFilter]}问题`;
  for (const stage of ['difficult', 'source', 'translation', 'timing', 'blocked', 'all']) $(`[data-action="review-${stage}"]`)?.setAttribute('aria-pressed', String(state.qualityFilter === (stage === 'all' ? '' : stage)));
  const selectedIssues = audit.entries.find((entry) => entry.id === state.selected)?.issues || [];
  const byId = new Map(audit.entries.map((entry) => [entry.id, entry]));
  const risks = new Map(audit.difficult.map((entry) => [entry.id, entry]));
  document.querySelectorAll('[data-risk]').forEach((node) => {
    const signals = risks.get(node.dataset.risk)?.signals;
    node.hidden = !signals;
    node.textContent = signals ? '疑难 · ' + signals.map((issue) => issue.message).join(' · ') : '';
  });
  const reviewed = $('#translation-reviewed');
  if (reviewed) reviewed.checked = !!selected()?.translation?.reviewed && !selectedIssues.some((issue) => issue.code === 'stale');
  const hints = selectedIssues.filter((issue) => showTranslations || issue.stage !== 'translation');
  $('#quality-detail').textContent = (showTranslations && audit.settingsError) || (hints.length
    ? '当前句：' + hints.map((issue) => issue.message).join('；') : '建议核对人名、数字和时间。未人工确认的字幕仍可导出为草稿。');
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
  const settings = state.project.settings; const busy = !!state.translationJob || !!state.processing;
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
  $('#translation-stop').hidden = !state.translationJob;
  renderTask(); clipUi(); studio.refresh();
}
async function refreshRecent() {
  try {
    const projects = await listProjects();
    $('#recent').innerHTML = projects.map((project) => `<button class="project ${project.id === state.project.id ? 'active' : ''}" data-project="${escape(project.id)}"><i></i><span><b>${escape(project.name)}</b><small>${project.count} 句 · ${escape(new Date(project.updatedAt).toLocaleDateString())}</small></span></button>`).join('') || '<p class="muted">导入文件或开始编辑后，项目会自动保存在这里。</p>';
  } catch { $('#recent').innerHTML = '<p class="muted">本地存储暂不可用，请使用 JSON 备份。</p>'; }
}
function reviewEntries(audit, stage) {
  if (stage === 'blocked') return audit.blockers;
  if (stage === 'difficult') return audit.difficult;
  return audit.entries.filter((entry) => entry.issues.some((issue) => issue.stage === stage));
}
function visibleLines() {
  const audit = state.qualityFilter ? projectAudit(state.project) : null;
  const selectedIds = audit && state.qualityFilter !== 'difficult' ? new Set(reviewEntries(audit, state.qualityFilter).map((entry) => entry.id)) : null;
  let lines = state.project.lines;
  if (state.qualityFilter === 'difficult') {
    const byId = new Map(lines.map((item) => [item.id, item]));
    lines = audit.difficult.map((entry) => byId.get(entry.id));
  }
  return lines.filter((item) => (!state.query || item.text.includes(state.query) || item.translation?.text.includes(state.query)) && (!state.onlyUnreviewed || !item.reviewed) && (!selectedIds || selectedIds.has(item.id)));
}
function emptyRows() {
  if (state.qualityFilter && !state.query && !state.onlyUnreviewed && state.project.lines.length)
    return '<div class="empty-state"><b>本轮检查完成</b><p>此项已无待处理字幕。返回全部字幕，继续复核或导出。</p><button class="ghost" data-action="review-all">显示全部字幕</button></div>';
  if (state.project.lines.length) return '<div class="empty-state"><b>没有匹配的片段</b><p>可以更换关键词，或清除筛选查看全部字幕。</p><button class="ghost" data-action="review-all">清除筛选</button></div>';
  if (state.project.audioBlob) return '<div class="empty-state"><b>媒体已就绪</b><p>在上方直接生成字幕，或调整识别设置。已有字幕也可导入校对。</p><a class="primary" href="#recognition">前往识别设置</a><button class="ghost" data-action="import-subtitles">导入字幕</button></div>';
  return '<div class="empty-state"><b>从已有字幕开始</b><p>可将音频和一份 SRT 或 LRC 一起拖入，或直接从空白字幕开始编辑。</p><button class="ghost" data-action="add">手工录入第一句</button></div>';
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
  $('#rows').innerHTML = lines.slice(0, state.limit).map((item) => `<article class="lyric-row ${item.id === state.selected ? 'selected-row' : ''}" data-id="${escape(item.id)}"><div class="line-tools"><button class="line-time" data-listen="${escape(item.id)}" aria-label="回听 ${escape(formatTime(item.start))}">${formatTime(item.start, 2)}<br><span>▶ 回听</span></button><button class="line-wave" data-locate="${escape(item.id)}" aria-label="定位到时间轴 ${formatTime(item.start)}">调时间</button></div><div class="line-body"><textarea class="caption" rows="2" aria-label="${escape(formatTime(item.start, 2))} 的字幕" data-text="${escape(item.id)}">${escape(item.text)}</textarea><span class="line-meta">${item.reviewed ? '✓ 已校对' : '待校对'} · ${item.timestampType === 'manual' ? '手动时间' : item.timestampType === 'word' ? '逐词时间' : '片段范围，请回听校准'}</span><span class="risk-note" data-risk="${escape(item.id)}" hidden></span>${translationMarkup(item, document)}</div></article>`).join('') || emptyRows();
  $('#visible-count').textContent = filtered ? `匹配 ${lines.length} 句 · 项目共 ${state.project.lines.length} 句` : `共 ${lines.length} 句`;
  if (lines.length > state.limit) $('#visible-count').textContent += ` · 已显示 ${state.limit} 句`;
  $('#more').hidden = lines.length <= state.limit; counts(); syncPlayback(true); timeline.draw();
}
function selected() { return state.project.lines.find((item) => item.id === state.selected); }
function revealSelected(focusField) {
  const row = [...document.querySelectorAll('.lyric-row')].find((entry) => entry.dataset.id === state.selected);
  if (!row) return;
  if (focusField) (row.querySelector(focusField) || row.querySelector('[data-text]')).focus({ preventScroll: true });
  row.scrollIntoView({ block: 'nearest' });
}
function locateSelection() {
  const item = selected();
  if (!item) return;
  state.audio?.pause(); state.audition = null;
  seek(item.start, true);
  timeline.focus();
  $('.player-card').scrollIntoView({ block: 'nearest' });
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
  renderQuality(); timeline.draw();
}
function renderSelection() {
  translationUi();
  const item = selected();
  const translationReviewed = item?.translation?.reviewed && !projectAudit(state.project).entries.find((entry) => entry.id === item.id)?.issues.some((issue) => issue.code === 'stale');
  $('#selection').innerHTML = item ? `<div class="time-fields"><label>开始<input id="start" value="${formatTime(item.start)}" inputmode="decimal"></label><label>结束<input id="end" value="${formatTime(item.end)}" inputmode="decimal"></label></div><div class="edit-actions"><button class="ghost" data-action="set-start">当前位置 → 开始</button><button class="ghost" data-action="set-end">当前位置 → 结束</button><button class="ghost" data-action="audition">回听当前句</button><button class="ghost" data-action="split">在播放位置拆分</button><button class="ghost" data-action="merge">与下一句合并</button><button class="ghost danger" data-action="delete">删除此句</button></div><label class="review-toggle"><input id="reviewed" type="checkbox" ${item.reviewed ? 'checked' : ''}>${state.project.audioBlob ? '原文已回听确认' : '原文文字已确认'}</label>${item.translation ? `<label class="review-toggle"><input id="translation-reviewed" type="checkbox" ${translationReviewed ? 'checked' : ''}>译文已核对确认</label>` : ''}<p class="muted">拆分文字使用编辑框中的光标位置。时间格式：01:23.450。</p>` : '<p class="muted">选择一句，调整时间、拆分或合并。</p>';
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
  $('#recognize').disabled = !!state.processing || !state.online || !state.project.audioBlob || !!state.job || !!state.translationJob;
  $('#recognize').textContent = state.job ? '正在识别…' : '开始识别'; $('#stop').hidden = !state.job;
  if (state.job) $('#job-status').textContent = `已等待 ${Math.floor((Date.now() - state.job.started) / 1000)} 秒。模型加载和长录音识别可能需要较长时间。`;
  translationUi();
}
function duration() { return state.audio?.duration && Number.isFinite(state.audio.duration) ? state.audio.duration : state.project.audioMeta?.duration || Math.max(0, ...state.project.lines.map((item) => item.end)); }
function playerInfo() {
  $('#play').disabled = !state.audio;
  $('#seek').disabled = !duration();
  $('#audio-name').textContent = state.project.audioMeta?.name || '尚未关联音频';
  $('#audio-info').textContent = state.project.audioMeta ? `${(state.project.audioMeta.size / 1048576).toFixed(1)} MB · ${formatTime(duration(), 0)}` : '导入音视频、LRC、SRT、ASS、VTT 或 Kiko 项目';
  $('#audio-message').textContent = state.project.audioMeta && !state.project.audioBlob ? '此项目尚未关联音频，请选择原文件后回听。' : '';
  $('#seek').max = String(duration() || 1); $('#duration').textContent = formatTime(duration(), 0); jobUi(); syncPlayback(true);
}
function syncPlayback(silent = false) {
  timeline.sync(); studio.preview(state.current);
  $('#seek').value = String(state.current); $('#current-time').textContent = formatTime(state.current, 1);
  $('#play').textContent = state.audio && !state.audio.paused ? 'Ⅱ' : '▶';
  $('#play').setAttribute('aria-label', state.audio && !state.audio.paused ? '暂停' : '播放');
  const active = state.project.lines.find((item) => state.current >= item.start && state.current < item.end)?.id;
  document.querySelectorAll('.lyric-row').forEach((row) => row.classList.toggle('now', row.dataset.id === active));
  if (active !== state.active) {
    state.active = active;
    if (!silent && $('#follow').checked && !state.query && !state.onlyUnreviewed && !state.qualityFilter && !['TEXTAREA', 'INPUT', 'SELECT'].includes(document.activeElement.tagName)) {
      const index = state.project.lines.findIndex((item) => item.id === active);
      if (index >= state.limit) { state.limit = index + 50; renderRows(); }
      [...document.querySelectorAll('.lyric-row')].find((row) => row.dataset.id === active)?.scrollIntoView({ block: 'nearest' });
    }
  }
}
function seek(time, silent = false) { state.current = Math.min(duration(), Math.max(0, Number(time) || 0)); if (state.audio) state.audio.currentTime = state.current; syncPlayback(silent); timeline.sync(true); }
async function play() {
  if (!state.audio) return notify('请先关联音频。');
  if (!state.audio.paused) { state.audio.pause(); state.audition = null; return; }
  try { await state.audio.play(); } catch { notify('无法播放音频，请尝试 WAV 或 MP3 文件。'); }
}
async function audition() {
  const item = selected();
  if (!item || !state.audio) return notify('请先选择一句并关联音频。');
  if (item.end <= item.start) return notify('请先设置有效的开始和结束时间。');
  seek(item.start, true); state.audition = item.id;
  try { await state.audio.play(); } catch { notify('音频播放失败，请重新关联文件。'); }
}
// Animation frames keep short auditions precise. timeupdate also enforces
// the boundary when the page is in the background.
function checkPlaybackEnd() {
  const audio = state.audio;
  const loop = $('#loop').checked;
  if (!audio || audio.paused || (!loop && !state.audition)) return;
  const item = loop ? selected() : state.project.lines.find((entry) => entry.id === state.audition);
  if (!item || item.end <= item.start || audio.currentTime < item.end) return;
  if (!loop) { audio.pause(); state.audition = null; }
  state.current = loop ? item.start : item.end;
  audio.currentTime = state.current;
}
function bindAudio() {
  state.track = null; state.clip = null; state.clipMessage = '';
  state.waveMessage = state.project.audioBlob ? '正在解析波形…' : '未关联音频 · 可拖动字幕边界';
  if (state.audio) { state.audio.onplay = state.audio.onpause = state.audio.ontimeupdate = state.audio.onended = state.audio.onloadedmetadata = state.audio.onerror = null; state.audio.pause(); }
  const picture = studio.reset();
  if (state.url) URL.revokeObjectURL(state.url);
  state.audio = null; state.url = ''; state.current = 0; state.active = null; state.audition = null;
  if (state.project.audioBlob) {
    const id = state.project.id;
    state.url = URL.createObjectURL(state.project.audioBlob); const audio = picture || new Audio(state.url); state.audio = audio;
    if (picture) picture.src = state.url;
    const trackUrl = state.url;
    decodeTrack(state.project.audioBlob, () => state.url === trackUrl).then((track) => {
      if (!track || state.url !== trackUrl) return;
      state.track = track; state.waveMessage = '';
      if (!state.project.audioMeta.duration) { state.project.audioMeta.duration = track.duration; playerInfo(); }
      timeline.draw(); clipUi(); studio.refresh();
    }).catch(() => {
      if (state.url !== trackUrl) return;
      state.waveMessage = '无法解析波形或截取音频，请尝试 WAV / MP3。';
      timeline.draw(); clipUi(); studio.refresh();
    });
    audio.volume = Number($('#volume').value); audio.playbackRate = Number($('#speed').value);
    audio.onloadedmetadata = () => { if (id !== state.project.id) return; if (Number.isFinite(audio.duration)) { state.project.audioMeta.duration = audio.duration; changed(); } playerInfo(); timeline.draw(); };
    audio.onerror = () => { if (id === state.project.id) $('#audio-message').textContent = '工作台无法解码此媒体。可尝试转换成 WAV / MP3；本地识别仍可尝试读取原文件。'; };
    audio.onplay = audio.onpause = () => syncPlayback(true);
    audio.ontimeupdate = () => {
      if (id !== state.project.id) return;
      checkPlaybackEnd();
      state.current = audio.currentTime;
      syncPlayback(!!state.audition || audio.paused);
    };
    audio.onended = () => { const item = selected(); if ($('#loop').checked && item && item.end > item.start && item.start < audio.duration) { audio.currentTime = item.start; audio.play().catch(() => {}); } else { state.audition = null; syncPlayback(); } };
  }
  playerInfo(); timeline.reset();
}
async function leaveCurrent() {
  if (state.processing || state.job || state.translationJob) { notify('请先等待识别 / 翻译结束，或停止等待结果后切换项目。'); return false; }
  try { await saver.flush(); return true; } catch { notify('项目尚未保存。请重试保存，或下载备份后再关闭页面。'); return false; }
}
function renderProject() {
  // Existing IndexedDB projects predate translation settings.
  if (!languageLabels[state.project.settings.translationSource]) state.project.settings.translationSource = 'ja';
  if (!languageLabels[state.project.settings.translationTarget]) state.project.settings.translationTarget = 'zh';
  if (!['sakura-galtransl-7b-v3.7', 'm2m100-418m-int8'].includes(state.project.settings.translationModel)) state.project.settings.translationModel = state.project.settings.translationSource === 'ja' && state.project.settings.translationTarget === 'zh' ? 'sakura-galtransl-7b-v3.7' : 'm2m100-418m-int8';
  state.project.settings.translationGlossary ||= '';
  normalizeOutput(state.project.settings);
  $('#export-content').value = state.project.settings.exportContent;
  $('#export-format').value = state.project.settings.exportFormat;
  state.taskMessage = '';
  state.audit = null;
  $('#save-status').textContent = '修改后自动保存';
  $('#project-name').value = state.project.name; state.selected = state.project.lines[0]?.id || null; state.history = new History();
  resetFilters(); state.deferredRows = false; state.editGroup = null; state.caret = null;
  $('#job-status').textContent = '';
  $('#translation-job-status').textContent = '';
  renderRows(); renderSelection(); renderModels(); renderReviews(); renderPending(); bindAudio(); refreshRecent();
}
async function activate(project) { state.project = project; renderProject(); try { await setActiveProject(project.id); } catch { /* Saving reports a concrete error on the first edit. */ } }
function isAudioFile(file) {
  return /^(audio|video)\//.test(file.type) || /\.(mov|m4v|mkv|ogv|wav|mp3|m4a|flac|ogg|opus|aac|mp4|webm|wma|aiff)$/i.test(file.name);
}
function attachAudio(project, file) {
  project.audioBlob = file;
  project.audioMeta = { name: file.name, size: file.size, type: file.type, lastModified: file.lastModified, duration: 0 };
}
async function importFiles(files, relink = false) {
  if (!files.length || $('#app').inert || state.importing || $('#studio').open) return;
  state.importing = true;
  try {
    if (!(await leaveCurrent())) return;
    const pair = files.length === 2 && !relink;
    const file = pair ? files.find((entry) => /\.(lrc|srt|vtt|ass)$/i.test(entry.name)) : files[0];
    const audio = pair && file && files.find((entry) => entry !== file && isAudioFile(entry));
    if (files.length > 1 && !audio) throw new Error('请选择一个文件，或同时选择一份音视频和一份 LRC / SRT / ASS / VTT 字幕。');
    const extension = file.name.split('.').at(-1).toLowerCase();
    if (!relink && extension === 'kiko') {
      await activate(await unpackProject(file)); changed();
      notify('已打开 Kiko 项目。'); return;
    }
    if (!relink && ['json', 'lrc', 'srt', 'vtt', 'ass'].includes(extension)) {
      if (extension !== 'json' && file.size > 10 * 1048576) throw new Error('字幕文件不能超过 10 MB。');
      if (extension === 'json' && file.size > 128 * 1048576 &&
          !window.confirm('这个项目超过 128 MB，读取会占用较多内存。确认是可信的 Kiko 备份并继续？')) return;
      const text = await file.text();
      if (extension === 'json') { await activate(parseProject(text)); changed(); }
      else if (audio) {
        const project = newProject();
        if (!state.project.audioMeta && !state.project.lines.length) project.settings = { ...state.project.settings };
        project.lines = importCaptions(text, extension);
        project.name = audio.name.replace(/\.[^.]+$/, '');
        attachAudio(project, audio);
        await activate(project); changed();
        notify(`已关联 ${audio.name}，并导入 ${project.lines.length} 句字幕。`);
        return;
      } else {
        const lines = importCaptions(text, extension, duration());
        state.taskMessage = ''; resetFilters();
        checkpoint(); state.project.lines = lines; state.selected = lines[0]?.id; state.project.qualityChecks = []; state.project.pendingResult = null;
        if (!state.project.audioMeta) { state.project.name = file.name.replace(/\.[^.]+$/, ''); $('#project-name').value = state.project.name; }
        renderRows(); renderSelection(); renderReviews(); renderPending(); playerInfo(); changed();
      }
    } else {
      if (!isAudioFile(file)) throw new Error('请选择音视频、LRC、SRT、ASS、VTT 或 Kiko 文件。');
      if (!relink && (state.project.lines.length || state.project.audioMeta)) await activate(newProject());
      state.taskMessage = ''; attachAudio(state.project, file);
      if (!relink) { state.project.name = file.name.replace(/\.[^.]+$/, ''); $('#project-name').value = state.project.name; }
      bindAudio(); renderRows(); changed();
    }
    if (['lrc', 'srt', 'ass', 'vtt'].includes(extension)) notify(`已导入 ${state.project.lines.length} 句字幕，可撤销。`);
    else if (extension === 'json') notify('项目已恢复。关联原音频后即可回听。');
    else notify(`已关联媒体：${file.name}`);
  } catch (error) { notify(`导入失败：${error.message}`); }
  finally { state.importing = false; clipUi(); studio.refresh(); }
}
function download(text, name, type) {
  const url = URL.createObjectURL(text instanceof Blob ? text : new Blob([text], { type }));
  const anchor = document.createElement('a');
  anchor.href = url; anchor.download = name;
  document.body.append(anchor);
  try { anchor.click(); }
  finally { anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 60000); }
}
function filename() { return (state.project.name || 'kiko').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_'); }
function backup() { download(JSON.stringify(portableProject(state.project)), `${filename()}.kiko.json`, 'application/json;charset=utf-8'); notify('已发起 JSON 下载，媒体需另行保留。'); }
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
    if (item[field] === time) { $('#' + field).value = formatTime(time); return; }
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
function clipTarget(target) {
  const item = state.project.lines.find((entry) => entry.id === target.id);
  return sameTarget(item, target) ? item : null;
}
function clipUi() {
  const item = selected();
  if (state.clip && !clipTarget(state.clip.target)) {
    state.clip = null; state.clipMessage = '原文或时间已改变，候选已失效，请重新识别。';
  }
  const busy = !!(state.processing || state.job || state.translationJob);
  $('#clip-stop').hidden = !state.job?.target;
  $('#clip-play').disabled = !state.audio || !item;
  $('#clip-edit').disabled = !item;
  const button = $('#clip-run');
  button.disabled = busy || !item || !state.online || !state.track || !!state.clip || !!state.project.pendingResult;
  button.title = '使用识别模型 ' + state.project.settings.model + '，仅发送本句音频到本机服务';
  button.textContent = state.job?.target ? '正在识别本句…' : '局部重新识别';
  $('#clip-status').hidden = !state.clipMessage && !state.job?.target;
  $('#clip-status').textContent = state.job?.target ? '正在识别 ' + formatTime(state.job.target.start) + ' · ' + state.project.settings.model : state.clipMessage;
  $('#clip-result').hidden = !state.clip;
  if (state.clip) {
    const { target, candidate } = state.clip;
    $('#clip-before').textContent = formatTime(target.start) + ' 原文 · ' + target.text;
    $('#clip-after').textContent = '候选 · ' + candidate.text;
    $('[data-action="apply-clip"]').disabled = busy;
  }
}
function applyClip() {
  if (!state.clip || state.job || state.translationJob || state.processing) return;
  const item = clipTarget(state.clip.target);
  if (!item) return clipUi();
  const { candidate } = state.clip;
  state.clip = null; state.clipMessage = ''; $('#job-status').textContent = '';
  resetFilters();
  state.limit = Math.max(state.limit, state.project.lines.indexOf(item) + 1);
  mutate(() => {
    state.selected = item.id;
    Object.assign(item, candidate);
  });
  timeline.focus();
  notify('已采用本句，保留时间和已有译文。请回听确认。');
}
async function recognize(local = false) {
  if (state.job || state.translationJob || !state.online || !state.project.audioBlob || state.importing) return;
  if (state.project.pendingResult) return notify('请先选择采用或保留当前待处理的识别结果。');
  if (state.clip) return notify('请先处理局部重新识别候选。');
  const item = local && selected();
  if (local && (!item || !state.track || state.processing)) return;
  const target = item ? { id: item.id, text: item.text, start: item.start, end: item.end } : null;
  if (local && (target.start >= state.track.duration || target.end > state.track.duration + 0.05)) {
    return notify('本句超出录音长度，请先调整时间。');
  }
  const audio = local ? clipWav(state.track, target.start, target.end) : state.project.audioBlob;
  state.clipMessage = '';
  const original = local ? null : JSON.stringify(state.project.lines);
  const controller = new AbortController(); const job = { controller, target, started: Date.now() }; state.job = job;
  const settings = { ...state.project.settings };
  renderModels();
  try {
    const data = await transcribeMedia(apiUrl, state.engine, audio, local ? 'clip.wav' : state.project.audioMeta.name, settings, controller.signal, local, fetch);
    if (state.job !== job) return;
    controller.signal.throwIfAborted();
    if (local) {
      const candidate = clipCandidate(data, target, settings.model);
      if (!clipTarget(target)) state.clipMessage = '原文或时间已改变，未应用识别结果。';
      else if (!candidate) state.clipMessage = '本句未检测到语音，已保留原文。可调整边界后重试。';
      else state.clip = { target, candidate };
      $('#job-status').textContent = state.clipMessage || '本句识别完成，请在波形下方对比候选。';
      return;
    }
    const result = transcript(data, settings.model);
    if (state.project.lines.length || JSON.stringify(state.project.lines) !== original) { state.project.pendingResult = result; renderPending(); changed(); }
    else applyResult(result);
    $('#job-status').textContent = result.lines.length ? `识别完成，共 ${result.lines.length} 句。请回听校对，片段时间不一定代表逐词时间。` : '未检测到可识别的语音。可以撤销以恢复原文字。';
    return !state.project.pendingResult && result.lines.length > 0;
  } catch (error) {
    if (state.job === job) $('#job-status').textContent = error.name === 'AbortError' ? '已停止等待；服务器可能仍在处理此音频。' : `识别失败：${error.message}`;
    if (local && state.job === job) state.clipMessage = $('#job-status').textContent;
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
    state.hardware = data.hardware; state.modelStatus = data.models; state.translationStatus = data.translation || null; translationUi();
    studio.updateModels();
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
async function prepareTranslationModel(modelId = state.project.settings.translationModel) {
  try {
    const response = await fetch(`${apiUrl}/translation/models/${encodeURIComponent(modelId)}/prepare`, { method: 'POST', signal: AbortSignal.timeout(5000) });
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
  if (currentOnly && selected() && protectedTranslation(selected()) &&
      !window.confirm('当前句有人工译文。重译成功后将替换它，可用撤销恢复。继续重译？')) return;
  const documentLines = structuredClone(state.project.lines);
  const indexed = translationDocument(documentLines);
  const candidates = currentOnly ? [selected()].filter(Boolean) : documentLines;
  const originals = candidates.filter((item) => item.text.trim() && (currentOnly ||
    (!protectedTranslation(item) && !translationCurrent(item, source, target, model, recipe, indexed)))).map((item) => currentOnly ? structuredClone(item) : item);
  if (!originals.length) return notify(projectAudit(state.project).protectedPending
    ? '人工译文已保留，请定位待复核句，确认或单独重译。' : '没有需要翻译的句子。可选择一句后点击“重译当前句”。');
  const projectId = state.project.id; const controller = new AbortController();
  const job = { controller }; state.translationJob = job; jobUi();
  const batches = translationBatches(documentLines, originals, advanced);
  let done = 0; let applied = 0; let skipped = 0; let warningCount = 0;
  try {
    for (const batch of batches) {
      if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
      $('#translation-job-status').textContent = `正在翻译 ${done + 1}–${done + batch.length} / ${originals.length} 句 · 已保存 ${applied} 句；每批完成自动保存。`;
      renderTask();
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
function outputName() {
  const { exportContent, exportFormat } = state.project.settings;
  return `${({ original: '原文', translated: '译文', bilingual: '双语' })[exportContent]} ${exportFormat.toUpperCase()}`;
}

function taskPlan() {
  const { settings, audioBlob, lines, pendingResult } = state.project;
  const needSource = !lines.length;
  const translate = settings.exportContent !== 'original';
  const empty = needSource && !audioBlob;
  const audit = state.audit;
  const blockers = translate ? audit?.blockers || [] : [];
  const reviewOnly = !!blockers.length && blockers.length === audit.protectedPending;
  const ready = !needSource && !blockers.length && (!translate || !audit?.settingsError);
  const required = [];
  if (needSource) {
    const ids = new Set([settings.model]);
    if (settings.profile === 'longform_verified' && settings.verificationStrategy === 'cross_model') ids.add('large-v3');
    for (const id of ids) {
      const model = state.engine?.models?.find((item) => item.id === id);
      required.push({ id, label: model?.label || id, available: model?.available,
        status: state.modelStatus?.find((item) => item.id === id)?.state });
    }
  }
  if (translate && !ready && !reviewOnly) {
    const model = state.translationStatus?.models?.find((item) => item.id === settings.translationModel);
    required.push({ id: settings.translationModel, label: model?.label || settings.translationModel,
      status: model?.state, available: model?.available ?? state.translationStatus?.available, translation: true });
  }
  const missing = required.filter((m) => m.status && m.status !== 'downloading' && (m.status !== 'ready' || !m.available));
  let error = ''; let canPrepare = false;
  if (pendingResult) error = '先决定是否采用新的识别结果。';
  else if (translate && audit?.settingsError) error = audit.settingsError;
  else if (translate && settings.translationSource === settings.translationTarget) error = '请在翻译设置中选择不同的原文和译文语言。';
  else if (needSource && translate && settings.translationSource !== 'ja') error = '音频识别输出日语，请将翻译原文语言设为日语。';
  else if (!ready && !reviewOnly && !state.online) error = '请连接本机服务后开始处理。';
  else if (required.some((m) => !m.translation && !m.available)) error = '识别引擎不可用，请更换模型。';
  else if (required.some((m) => !m.status)) error = '正在检查模型，请稍候。';
  else if (required.some((m) => m.status === 'downloading')) error = '正在下载所需模型，完成后即可开始。';
  else if (missing.length) { canPrepare = true; error = '请先下载或修复所需模型。'; }
  return { empty, ready, canPrepare, reviewOnly, translate, needSource, required, missing, error, blockers };
}

function renderTask() {
  const plan = taskPlan();
  const { empty, ready, reviewOnly, needSource, translate, required, missing, error } = plan;
  const busy = !!(state.job || state.translationJob || state.processing);
  const title = outputName();
  const button = $('#process');
  const prepare = $('#prepare-task');
  const showDownload = !empty && !busy && plan.canPrepare;
  $('#export').textContent = '导出' + title;
  $('#export-content').disabled = $('#export-format').disabled = busy;
  $('#demo').hidden = !empty || busy;
  $('#import-project').hidden = empty;
  $('#export').hidden = empty;
  $('#task-stop').hidden = !(state.job || state.translationJob);
  $('.player-card').hidden = empty && !state.project.audioMeta;
  $('.task-card').classList.toggle('intro', empty);
  $('.workspace').classList.toggle('start-screen', empty);
  $('#task-heading').textContent = empty ? '把日语音视频做成字幕' : ready ? title + ' · 可导出' :
    needSource ? (translate ? '识别日语 → 翻译 → ' : '识别日语 → ') + title : title + ' · 待处理';
  const labels = required.map((m) => m.label).join('  +  ');
  const license = missing.some((m) => m.id.startsWith('sakura')) ? ' Sakura 权重仅供非商业使用。' : '';
  $('#task-info').textContent = empty ? '拖入音视频、字幕或 .kiko 项目。示例无需下载模型，可直接练习编辑和导出。' :
    ready ? '导出前请核对人名、数字和时间。' :
    reviewOnly ? '人工译文已保留。请复核后确认，或选择单句重译。' :
    [labels, error || '使用本机模型，完成后可继续编辑。'].filter(Boolean).join(' · ') + license;
  prepare.hidden = !showDownload;
  prepare.textContent = missing.some((m) => m.status === 'error') ? '重试下载' : '下载所需模型';
  button.hidden = showDownload || ready || busy;
  button.disabled = !empty && !!error && !reviewOnly;
  button.textContent = empty ? '选择文件' : reviewOnly ? '复核人工译文' :
    needSource ? '一键生成' + title : '补译 / 更新机器译文';
  const status = state.job?.batch ? '正在批量处理，可在批量处理面板查看进度。' : state.job?.compare ? '正在对比本句，打开多模型对比查看候选。' : state.job ? $('#job-status').textContent || '正在识别…' :
    state.translationJob ? $('#translation-job-status').textContent || '正在翻译…' : state.taskMessage;
  $('#task-status').hidden = !status;
  $('#task-status').textContent = status || '';
  $('.task-card').hidden = ready && !busy && !state.taskMessage && !state.project.pendingResult;
}

async function processTask() {
  if (state.processing || state.job || state.translationJob || state.importing) return;
  const plan = taskPlan();
  if (plan.empty) return action('import');
  if (plan.reviewOnly && !state.project.pendingResult) return action('review-blocked');
  if (plan.error) return notify(plan.error);
  if (plan.ready) return;
  state.processing = true;
  state.taskMessage = '';
  const settings = JSON.stringify(state.project.settings);
  try {
    if (plan.needSource) {
      const applied = await recognize();
      if (!applied) {
        state.taskMessage = state.project.pendingResult ? '识别结果已保留，请先确认是否采用。' : $('#job-status').textContent;
        return;
      }
      await saver.flush();
      if (settings !== JSON.stringify(state.project.settings)) {
        state.taskMessage = '设置已变更，已保存原文。请检查设置后继续。';
        return;
      }
    }
    if (plan.translate) {
      $('#translation-job-status').textContent = '';
      await translateLines();
      state.taskMessage = $('#translation-job-status').textContent;
    } else state.taskMessage = $('#job-status').textContent;
  } catch (error) {
    state.taskMessage = state.save === 'error' ? '原文保存失败，请先备份或重试保存。' : error.message;
  } finally {
    state.processing = false;
    jobUi();
  }
}

async function exportProject() {
  const { lines, settings } = state.project;
  if (!lines.length) return notify('还没有可导出的文字。');
  const { exportContent: mode, exportFormat: format } = settings;
  const options = mode === 'original' ? {} : translationOptions(settings);
  if (mode !== 'original') {
    const { blockers, protectedPending } = projectAudit(state.project);
    if (blockers.length) {
      const missing = blockers.filter((entry) => entry.issues.some((issue) => issue.code === 'missing')).length;
      const message = [missing && `缺译 ${missing} 句`, blockers.length > missing && `过期 ${blockers.length - missing} 句`,
        protectedPending && `其中人工译文 ${protectedPending} 句需复核`].filter(Boolean).join('，');
      state.qualityFilter = '';
      await action('review-blocked');
      return notify(`${message}。已定位至 ${formatTime(blockers[0].start, 2)}，处理后再导出。`);
    }
  }
  download(exportCaptions(lines, format, { ...options, mode, style: settings }), `${filename()}.${format}`, 'text/plain;charset=utf-8');
}
async function action(name) {
  if ($('#app').inert) return;
  switch (name) {
    case 'process': await processTask(); break;
    case 'task-stop': (state.job || state.translationJob)?.controller.abort(); break;
    case 'prepare-task': {
      const plan = taskPlan();
      if (!plan.canPrepare || state.processing || state.job || state.translationJob || !state.online || plan.empty) return;
      for (const model of plan.missing) {
        if (model.translation) await prepareTranslationModel(model.id);
        else await prepareModel(model.id);
      }
      break;
    }
    case 'demo': {
      if (state.importing || state.project.lines.length || state.project.audioBlob) return;
      state.importing = true;
      try {
        if (!await leaveCurrent()) return;
        const project = newProject();
        project.name = '示例字幕 · 雨后的车站';
        project.lines = [
          ['雨、もうやんだね。', '雨已经停了。'],
          ['駅まで一緒に歩かない？', '一起走到车站吧？'],
          ['うん、少し遠回りしよう。', '好呀，绕点远路吧。'],
        ].map(([text, translation], index) => ({
          ...line(index * 3, index * 3 + 2.8, text),
          translation: { text: translation, sourceText: text, source: 'ja', target: 'zh', model: 'manual', edited: true },
        }));
        await activate(project); changed();
        notify('示例为预写的双语字幕，不含音频。可直接编辑、确认并导出。');
      } finally { state.importing = false; }
      break;
    }
    case 'review-difficult': case 'review-source': case 'review-translation': case 'review-timing': case 'review-all': {
      const stage = name === 'review-all' ? '' : name.slice(7);
      const audit = projectAudit(state.project);
      const ids = reviewEntries(audit, stage).map((entry) => entry.id);
      const next = state.qualityFilter === stage ? ids[(ids.indexOf(state.selected) + 1) % ids.length] : ids[0];
      resetFilters(); state.qualityFilter = stage;
      if (next) { state.selected = next; state.limit = Math.max(200, ids.indexOf(next) + 1); }
      else if (!stage) state.selected ||= state.project.lines[0]?.id;
      renderRows(); renderSelection();
      if (next && stage === 'difficult') locateSelection();
      else if (next) revealSelected();
      if (stage && !ids.length) notify('此阶段暂时没有待处理提示。');
      break;
    }
    case 'quick-model': if (!state.job && !state.processing && !state.importing && !state.translationJob) { Object.assign(state.project.settings, { model: 'small', profile: 'standard' }); renderModels(); changed(); } break;
    case 'new': if (!state.importing) { state.importing = true; try { if (await leaveCurrent()) await activate(newProject()); } finally { state.importing = false; } } break;
    case 'import': case 'relink': case 'import-subtitles': {
      const picker = $('#file');
      picker.dataset.relink = name === 'relink' ? 'true' : '';
      picker.multiple = name === 'import';
      picker.accept = name === 'relink' ? audioAccept : name === 'import-subtitles' ? '.lrc,.srt,.ass,.vtt' : importAccept;
      picker.click(); break;
    }
    case 'save': try { changed(); await saver.flush(); notify('项目已保存在本机。'); } catch { notify('保存失败，请下载 JSON 备份并保留原音频。'); } break;
    case 'project-file': download(packProject(state.project), filename() + '.kiko', 'application/octet-stream'); break;
    case 'backup': backup(); break;
    case 'export': await exportProject(); break;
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
    case 'edit-caption': revealSelected('[data-text]'); break;
    case 'recognize-clip': state.taskMessage = ''; await recognize(true); break;
    case 'apply-clip': applyClip(); break;
    case 'discard-clip': state.clip = null; state.clipMessage = ''; $('#job-status').textContent = ''; clipUi(); studio.refresh(); break;
    case 'recognize': state.taskMessage = ''; await recognize(); break;
    case 'translation-download': await prepareTranslationModel(); break;
    case 'translate': state.taskMessage = ''; await translateLines(); break;
    case 'translate-selected': state.taskMessage = ''; await translateLines(true); break;
    case 'translation-manual': if (selected() && !selected().translation) { checkpoint(); selected().translation = { text: '', sourceText: selected().text, source: state.project.settings.translationSource, target: state.project.settings.translationTarget, model: 'manual', edited: true }; renderRows(); changed(); } break;
    case 'translation-stop': state.translationJob?.controller.abort(); break;
    case 'stop': state.job?.controller.abort(); break;
    case 'apply-result': state.taskMessage = ''; if (state.project.pendingResult) applyResult(state.project.pendingResult); break;
    case 'discard-result': state.taskMessage = ''; state.project.pendingResult = null; renderPending(); changed(); break;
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
    const locate = event.target.closest('[data-locate]');
    if (locate) { select(locate.dataset.locate); locateSelection(); return; }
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
    changed(); timeline.draw();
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
  else if (target.id === 'export-content' || target.id === 'export-format') {
    const key = target.id === 'export-content' ? 'exportContent' : 'exportFormat';
    state.project.settings[key] = target.value;
    normalizeOutput(state.project.settings);
    state.taskMessage = '';
    if (key === 'exportContent' && ['translation', 'blocked', 'difficult'].includes(state.qualityFilter)) {
      resetFilters(); renderRows(); renderSelection();
    }
    changed();
  }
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
    if (state.translationJob || state.processing) return;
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
  if (event.isComposing || event.keyCode === 229 || $('#studio').open) return;
  const editing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName); const mod = event.ctrlKey || event.metaKey; const key = event.key.toLowerCase();
  let command;
  if (mod && key === 's') command = event.shiftKey ? 'project-file' : 'save';
  else if (event.altKey && key === 'r') command = 'recognize-clip';
  else if (event.altKey && key === 'd') command = 'review-difficult';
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
  const host = window.chrome?.webview;
  host?.addEventListener('message', async ({ data }) => {
    if (data !== 'closing') return;
    try {
      await saver.flush();
      host.postMessage(state.importing || state.processing || state.job || state.translationJob || state.clip || saver.pending ? 'busy' : 'saved');
    } catch { host.postMessage('busy'); }
  });
  host?.postMessage('ready');
}
initialize().then(() => { if (!$('#app').inert) { setInterval(checkEngine, 8000); setInterval(() => { if (state.job) jobUi(); }, 1000); } });
