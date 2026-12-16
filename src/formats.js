// Subtitle interchange. Internal times are seconds, ASS uses centiseconds.
export function subtitleStyle(settings = {}) {
  const color = /^#[\da-f]{6}$/i.test(settings.captionColor) ? settings.captionColor : '#ffffff';
  const size = Math.min(96, Math.max(20, Math.round(Number(settings.captionSize) || 48)));
  const position = ['top', 'middle', 'bottom'].includes(settings.captionPosition) ? settings.captionPosition : 'bottom';
  return { color, size, position, outline: settings.captionOutline !== 'off' };
}

function clock(seconds, scale) {
  const ticks = Math.round(seconds * scale);
  const value = Math.floor(ticks / scale);
  const pad = (v) => String(v).padStart(2, '0');
  return [scale === 100 ? Math.floor(value / 3600) : pad(Math.floor(value / 3600)),
    pad(Math.floor(value / 60) % 60), pad(value % 60)].join(':') + '.' + String(ticks % scale).padStart(scale === 100 ? 2 : 3, '0');
}

export function styledCaptions(lines, format, settings) {
  const { color, size, position, outline } = subtitleStyle(settings);
  const scale = format === 'ass' ? 100 : 1000;
  const time = (item) => {
    const end = Math.max(Math.round(item.start * scale) + 1, Math.round(item.end * scale));
    return [clock(item.start, scale), clock(end / scale, scale)];
  };
  if (format === 'vtt') {
    const line = { top: 8, middle: 48, bottom: 88 }[position];
    const shadow = outline ? 'text-shadow: 1px 1px 2px black, -1px -1px 2px black;' : '';
    const cues = lines.map((item) => {
      const text = item.text.replace(/\r/g, '').replace(/\n[ \t]*\n+/g, '\n').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
      return time(item).join(' --> ') + ' line:' + line + '% align:center\n' + text;
    });
    return 'WEBVTT\n\nSTYLE\n::cue { color: ' + color + '; font-size: ' + (size / 10.8).toFixed(2) + 'vh; ' + shadow + ' }\n\n' + cues.join('\n\n') + '\n';
  }
  const rgb = '&H00' + [5, 3, 1].map((i) => color.slice(i, i + 2)).join('').toUpperCase();
  const alignment = { top: 8, middle: 5, bottom: 2 }[position];
  const header = [
    '[Script Info]', 'ScriptType: v4.00+', 'PlayResX: 1920', 'PlayResY: 1080', 'WrapStyle: 0', 'ScaledBorderAndShadow: yes', '',
    '[V4+ Styles]', 'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    ['Style: Default', 'Microsoft YaHei UI', size, rgb, '&H000000FF', '&H00000000', '&H80000000', 0, 0, 0, 0, 100, 100, 0, 0, 1, outline ? 3 : 0, 0, alignment, 60, 60, 72, 1].join(','),
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  for (const item of lines) {
    // Keep user-entered override tags literal and prevent accidental ASS escapes.
    const text = item.text.replaceAll('{', '｛').replaceAll('}', '｝').replace(/\\(?=[Nnh])/g, '＼').replace(/\r?\n/g, '\\N');
    header.push('Dialogue: 0,' + time(item).join(',') + ',Default,,0,0,0,,' + text);
  }
  return '\ufeff' + header.join('\r\n') + '\r\n';
}

function seconds(stamp) {
  const parts = stamp.trim().split(':');
  if (!/^(?:\d+:)?[0-5]?\d:[0-5]\d\.\d{1,3}$/.test(stamp.trim())) throw new Error('字幕时间无效 ' + stamp);
  return parts.reduce((sum, part) => sum * 60 + Number(part), 0);
}

export function readCues(raw, format) {
  const text = raw.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
  const cues = [];
  if (format === 'vtt') {
    if (!/^WEBVTT(?:[ \t]|$)/m.test(text.split('\n')[0])) throw new Error('缺少 WEBVTT 文件头。');
    for (const block of text.split(/\n[ \t]*\n+/).slice(1)) {
      if (!block.trim() || /^(NOTE|STYLE|REGION)(\s|$)/.test(block)) continue;
      const lines = block.split('\n');
      if (!lines[0].includes('-->')) lines.shift();
      const match = lines.shift()?.match(/^(\S+)\s+-->\s+(\S+)/);
      if (!match) throw new Error('VTT 字幕缺少有效时间。');
      const body = lines.join('\n').trimEnd().replace(/<[^>]*>/g, '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
      cues.push({ start: seconds(match[1]), end: seconds(match[2]), text: body });
    }
  } else {
    let events = false, fields;
    for (const row of text.split('\n')) {
      if (row.startsWith('[')) events = /^\[Events\]/i.test(row);
      if (!events) continue;
      if (/^Format:/i.test(row)) fields = row.slice(7).toLowerCase().split(',').map((s) => s.trim());
      if (!/^Dialogue:/i.test(row)) continue;
      if (!fields?.includes('start') || !fields.includes('end') || fields.at(-1) !== 'text') throw new Error('ASS 事件格式不受支持。');
      const parts = row.slice(9).split(',');
      if (parts.length < fields.length) throw new Error('ASS 事件字段不完整。');
      const body = parts.slice(fields.length - 1).join(',').replace(/\{[^}]*\}/g, '').replace(/\\[nN]/g, '\n').replace(/\\h/g, ' ');
      cues.push({ start: seconds(parts[fields.indexOf('start')]), end: seconds(parts[fields.indexOf('end')]), text: body });
    }
  }
  if (!cues.length) throw new Error('未找到有效字幕。');
  return cues;
}
