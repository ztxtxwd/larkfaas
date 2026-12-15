/**
 * 从消息文本里提取链接，并识别飞书云文档 URL。
 *
 * 入站消息只保留可读文本：文本消息的 URL 原样存在；富文本的 `a` 节点会被
 * 渲染成 `文字 (url)`；markdown 节点里的链接也保留在文本里。因此全部链接
 * 都可以在这一层统一提取。
 */

export type LinkKind =
  | 'web'
  | 'feishu-docx'
  | 'feishu-doc'
  | 'feishu-sheet'
  | 'feishu-bitable'
  | 'feishu-wiki'
  | 'feishu-folder'
  | 'feishu-file'
  | 'feishu-unsupported';

export interface LinkRef {
  /** 归一化后的 URL（去掉 hash）。 */
  url: string;
  kind: LinkKind;
  /** 飞书云文档 token；wiki 链接里是 node token。 */
  token?: string;
  /** 链接里带的工作表 ID。 */
  sheetId?: string;
  /** 链接里带的多维表格数据表 ID。 */
  tableId?: string;
  /** 链接里带的多维表格视图 ID。 */
  viewId?: string;
  host?: string;
}

const FEISHU_HOST_SUFFIXES = ['feishu.cn', 'larksuite.com', 'larkoffice.com', 'feishu.net'];

/**
 * URL 提取：排除空白、尖括号、引号、反引号和中文标点。
 * ASCII 括号保留在 URL 里，最后由 trimUrl 平衡未闭合的括号。
 */
const URL_RE =
  /https?:\/\/[^\s<>"'`　、。，；：！？（）【】《》「」『』“”‘’]+/gi;

const TRAILING_PUNCTUATION = new Set([
  '.',
  ',',
  ';',
  ':',
  '!',
  '?',
  '。',
  '，',
  '；',
  '：',
  '！',
  '？',
  '、',
]);

function countChar(text: string, char: string): number {
  let count = 0;
  for (const item of text) if (item === char) count += 1;
  return count;
}

/** 去掉句末标点和没有配对的右括号；保留 Wikipedia 这类带成对括号的 URL。 */
function trimUrl(raw: string): string {
  let url = raw;
  for (;;) {
    const last = url.at(-1);
    if (!last) break;
    if (TRAILING_PUNCTUATION.has(last)) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ')' && countChar(url, ')') > countChar(url, '(')) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ']' && countChar(url, ']') > countChar(url, '[')) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === '}' && countChar(url, '}') > countChar(url, '{')) {
      url = url.slice(0, -1);
      continue;
    }
    break;
  }
  return url;
}

function isFeishuHost(host: string): boolean {
  const value = host.toLowerCase();
  return FEISHU_HOST_SUFFIXES.some(
    (suffix) => value === suffix || value.endsWith(`.${suffix}`),
  );
}

function pathSegment(segments: string[], index: number): string | undefined {
  const raw = segments[index];
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function validToken(token: string | undefined): string | undefined {
  if (!token) return undefined;
  return /^[A-Za-z0-9_-]{4,}$/.test(token) ? token : undefined;
}

function normalizedUrl(url: URL): string {
  const copy = new URL(url.toString());
  copy.hash = '';
  return copy.toString();
}

/**
 * 解析单个 URL。不是 http(s) 或无法解析时返回 undefined。
 * 普通网页也会返回 kind=web，方便调用方统一处理。
 */
export function classifyUrl(raw: string): LinkRef | undefined {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
  if (parsed.username || parsed.password) return undefined;

  const url = normalizedUrl(parsed);
  const host = parsed.hostname.toLowerCase();
  const base: LinkRef = { url, host, kind: 'web' };
  if (!isFeishuHost(host)) return base;

  const segments = parsed.pathname.split('/').filter(Boolean);
  const first = (segments[0] ?? '').toLowerCase();
  const token = validToken(pathSegment(segments, 1));
  const sheetId = parsed.searchParams.get('sheet') ?? parsed.searchParams.get('sheet_id') ?? undefined;
  const tableId = parsed.searchParams.get('table') ?? undefined;
  const viewId = parsed.searchParams.get('view') ?? undefined;
  const extra = {
    ...(sheetId ? { sheetId } : {}),
    ...(tableId ? { tableId } : {}),
    ...(viewId ? { viewId } : {}),
  };

  switch (first) {
    case 'docx':
      return token ? { ...base, kind: 'feishu-docx', token, ...extra } : base;
    case 'docs':
      return token ? { ...base, kind: 'feishu-doc', token, ...extra } : base;
    case 'sheets':
    case 'sheet':
      return token ? { ...base, kind: 'feishu-sheet', token, ...extra } : base;
    case 'base':
      return token ? { ...base, kind: 'feishu-bitable', token, ...extra } : base;
    case 'wiki': {
      // /wiki/<node_token> 是节点；/wiki/space/<id> 是知识空间入口，不能当节点读。
      const sub = (segments[1] ?? '').toLowerCase();
      if (sub === 'space' || sub === 'settings') {
        const spaceToken = validToken(pathSegment(segments, 2));
        return spaceToken
          ? { ...base, kind: 'feishu-unsupported', token: spaceToken, ...extra }
          : base;
      }
      return token ? { ...base, kind: 'feishu-wiki', token, ...extra } : base;
    }
    case 'drive': {
      const sub = (segments[1] ?? '').toLowerCase();
      const folderToken = validToken(pathSegment(segments, 2));
      if (sub === 'folder' && folderToken) {
        return { ...base, kind: 'feishu-folder', token: folderToken, ...extra };
      }
      return base;
    }
    case 'file':
      return token ? { ...base, kind: 'feishu-file', token, ...extra } : base;
    case 'mindnotes':
    case 'mindnote':
    case 'slides':
      return token ? { ...base, kind: 'feishu-unsupported', token, ...extra } : base;
    default:
      return base;
  }
}

/** 从一段文本里提取全部链接；按出现顺序去重。 */
export function extractLinks(text: string): LinkRef[] {
  const refs = new Map<string, LinkRef>();
  for (const match of text.matchAll(URL_RE)) {
    const raw = trimUrl(match[0]);
    if (raw.length < 8) continue;
    const ref = classifyUrl(raw);
    if (!ref) continue;
    if (!refs.has(ref.url)) refs.set(ref.url, ref);
  }
  return [...refs.values()];
}

/** 飞书云文档（不含普通网页）返回 true。 */
export function isFeishuDocLink(ref: LinkRef): boolean {
  return ref.kind !== 'web';
}

export function linkKindLabel(kind: LinkKind): string {
  switch (kind) {
    case 'feishu-docx':
    case 'feishu-doc':
      return '飞书文档';
    case 'feishu-sheet':
      return '飞书电子表格';
    case 'feishu-bitable':
      return '飞书多维表格';
    case 'feishu-wiki':
      return '飞书知识库';
    case 'feishu-folder':
      return '飞书云空间文件夹';
    case 'feishu-file':
      return '飞书云盘文件';
    case 'feishu-unsupported':
      return '飞书云文档';
    default:
      return '网页';
  }
}
