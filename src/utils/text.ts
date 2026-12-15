const ZERO_WIDTH_OR_CR_RE = /[\u200B-\u200D\uFEFF\r]/;
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g;

export function cleanText(text: string): string {
  if (!ZERO_WIDTH_OR_CR_RE.test(text)) return text;
  return text.replace(ZERO_WIDTH_RE, '').replace(/\r\n?/g, '\n');
}

export function truncate(text: string, maxChars: number, suffix = '…'): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  // maxChars 小于 suffix 长度时也必须守住上限：只截 suffix 本身。
  if (maxChars <= suffix.length) return suffix.slice(0, maxChars);
  return text.slice(0, maxChars - suffix.length) + suffix;
}

export function singleLine(text: string, maxChars: number): string {
  return truncate(cleanText(text).replace(/\s+/g, ' ').trim(), maxChars);
}

/** 按段落/换行尽量优雅地切分长文本。 */
export function splitText(text: string, maxChars: number): string[] {
  const clean = cleanText(text);
  // maxChars < 1 时 lastIndexOf 截点为 0 会死循环；收敛到至少 1。
  const limit = Math.max(1, Math.floor(maxChars));
  if (clean.length <= limit) return clean.length > 0 ? [clean] : [];
  const chunks: string[] = [];
  let rest = clean;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf(' ', limit);
    if (cut < limit * 0.5) cut = limit;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

/** 粗略的 markdown 探测：用于决定发纯文本还是 markdown 卡片。 */
export function looksLikeMarkdown(text: string): boolean {
  if (/^#{1,6}\s+\S/m.test(text)) return true;
  if (/```/.test(text)) return true;
  if (/^\s*\|.+\|/m.test(text) && /^\s*\|?[\s:|-]+\|?\s*$/m.test(text)) return true;
  if (/\*\*[^*\n]+\*\*/.test(text)) return true;
  if (/^\s*[-*+]\s+\S/m.test(text) && /\n/.test(text)) return true;
  if (/^\s*\d+\.\s+\S/m.test(text) && /\n/.test(text)) return true;
  if (/\[[^\]\n]+\]\([^)\n]+\)/.test(text)) return true;
  return false;
}

/** 把 markdown 压成一段纯文本，用于卡片 summary、错误提示等。 */
export function stripMarkdown(text: string): string {
  return cleanText(text)
    .replace(/```[^\n]*\n([\s\S]*?)```/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '• ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const DATE_TIME_FORMATTERS = new Map<string, Intl.DateTimeFormat>();
const CLOCK_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function getDateTimeFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = DATE_TIME_FORMATTERS.get(timeZone);
  if (!formatter) {
    // sv-SE 原生输出 YYYY-MM-DD HH:mm:ss，配合 hourCycle: 'h23' 避免 24:00，比 formatToParts 快 ~5x。
    formatter = new Intl.DateTimeFormat('sv-SE', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    if (DATE_TIME_FORMATTERS.size >= 32) DATE_TIME_FORMATTERS.clear();
    DATE_TIME_FORMATTERS.set(timeZone, formatter);
  }
  return formatter;
}

function getClockFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = CLOCK_FORMATTERS.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('zh-CN', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    if (CLOCK_FORMATTERS.size >= 32) CLOCK_FORMATTERS.clear();
    CLOCK_FORMATTERS.set(timeZone, formatter);
  }
  return formatter;
}

export function formatDateTime(ms: number, timeZone: string): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '';
  return getDateTimeFormatter(timeZone).format(date);
}

export function formatClock(ms: number, timeZone: string): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '';
  return getClockFormatter(timeZone).format(date);
}

export function formatDuration(ms: number | undefined): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minutes}m${rest.toString().padStart(2, '0')}s`;
}

export function safeJsonParse<T = unknown>(raw: string | undefined | null): T | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

export function utf8Length(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}
