/**
 * 飞书 docx block → Markdown。
 *
 * `docx/v1/documents/:id/raw_content` 只返回纯文本，会丢掉标题层级、列表、
 * 代码块、表格和图片。这里改用 blocks 接口，把常见 block 还原成模型更容易
 * 理解的 Markdown；图片保留 token，由 LinkService 按需下载成本地文件。
 */

type Raw = Record<string, unknown>;

export interface DocxImageRef {
  token: string;
  caption?: string;
  blockId: string;
  width?: number;
  height?: number;
}

export interface RenderedDocx {
  markdown: string;
  images: DocxImageRef[];
}

/** 官方 block_type 枚举。 */
const BLOCK = {
  PAGE: 1,
  TEXT: 2,
  HEADING1: 3,
  HEADING9: 11,
  BULLET: 12,
  ORDERED: 13,
  CODE: 14,
  QUOTE: 15,
  TODO: 16,
  BITABLE: 17,
  CALLOUT: 18,
  CHAT_CARD: 19,
  DIAGRAM: 20,
  DIVIDER: 21,
  FILE: 22,
  GRID: 23,
  GRID_COLUMN: 24,
  IFRAME: 25,
  IMAGE: 26,
  WIDGET: 27,
  MINDNOTE: 28,
  SHEET: 29,
  TABLE: 30,
  TABLE_CELL: 31,
  VIEW: 32,
  QUOTE_CONTAINER: 33,
  TASK: 34,
  LINK_PREVIEW: 47,
} as const;

/**
 * 代码块语言枚举。官方文档只给了名称顺序，按 1-based 序号映射；
 * 即使序号有偏差，代码围栏仍然有效，只是语言标签可能不准。
 */
const CODE_LANGUAGES: Record<number, string> = {
  1: 'plaintext',
  2: 'abap',
  3: 'ada',
  4: 'apache',
  5: 'apex',
  6: 'assembly',
  7: 'bash',
  8: 'csharp',
  9: 'cpp',
  10: 'c',
  11: 'cobol',
  12: 'css',
  13: 'coffeescript',
  14: 'd',
  15: 'dart',
  16: 'delphi',
  17: 'django',
  18: 'dockerfile',
  19: 'erlang',
  20: 'fortran',
  21: 'foxpro',
  22: 'go',
  23: 'groovy',
  24: 'html',
  25: 'htmlbars',
  26: 'http',
  27: 'haskell',
  28: 'json',
  29: 'java',
  30: 'javascript',
  31: 'julia',
  32: 'kotlin',
  33: 'latex',
  34: 'lisp',
  35: 'logo',
  36: 'lua',
  37: 'matlab',
  38: 'makefile',
  39: 'markdown',
  40: 'nginx',
  41: 'objective-c',
  42: 'openedgeabl',
  43: 'php',
  44: 'perl',
  45: 'postscript',
  46: 'powershell',
  47: 'prolog',
  48: 'protobuf',
  49: 'python',
  50: 'r',
  51: 'rpg',
  52: 'ruby',
  53: 'rust',
  54: 'sas',
  55: 'scss',
  56: 'sql',
  57: 'scala',
  58: 'scheme',
  59: 'scratch',
  60: 'shell',
  61: 'swift',
  62: 'thrift',
  63: 'typescript',
  64: 'vbscript',
  65: 'visualbasic',
  66: 'xml',
  67: 'yaml',
  68: 'cmake',
  69: 'diff',
  70: 'gherkin',
  71: 'graphql',
  72: 'glsl',
  73: 'properties',
  74: 'solidity',
  75: 'toml',
};

export function renderDocxBlocks(items: unknown[]): RenderedDocx {
  const blocks = new Map<string, Raw>();
  for (const item of items) {
    const block = asRecord(item);
    const id = asString(block?.block_id);
    if (block && id) blocks.set(id, block);
  }

  const page =
    [...blocks.values()].find((block) => blockType(block) === BLOCK.PAGE) ??
    [...blocks.values()].find((block) => !asString(block.parent_id));
  const rootIds = page ? childIds(page) : [...blocks.keys()];
  const images: DocxImageRef[] = [];
  const visited = new Set<string>();
  const out: string[] = [];
  for (const id of rootIds) {
    const rendered = renderBlock(id, blocks, images, visited, 0);
    if (rendered) out.push(rendered);
  }

  // 极少数文档没有 page 节点或 children 列表；兜底渲染所有顶层块。
  if (out.length === 0) {
    for (const [id, block] of blocks) {
      if (asString(block.parent_id)) continue;
      const rendered = renderBlock(id, blocks, images, visited, 0);
      if (rendered) out.push(rendered);
    }
  }

  const markdown = out.join('').trim();
  return { markdown, images };
}

function renderBlock(
  blockId: string,
  blocks: Map<string, Raw>,
  images: DocxImageRef[],
  visited: Set<string>,
  depth: number,
): string {
  if (depth > 30 || visited.has(blockId)) return '';
  const block = blocks.get(blockId);
  if (!block) return '';
  visited.add(blockId);

  const type = blockType(block);
  if (type === BLOCK.PAGE) return renderChildren(block, blocks, images, visited, depth);
  if (type === BLOCK.GRID || type === BLOCK.GRID_COLUMN || type === BLOCK.QUOTE_CONTAINER) {
    return renderChildren(block, blocks, images, visited, depth);
  }
  if (type === BLOCK.TABLE_CELL) {
    return renderChildren(block, blocks, images, visited, depth);
  }

  if (type === BLOCK.TEXT) {
    return paragraph(elementsText(block.text)) + renderChildren(block, blocks, images, visited, depth);
  }
  if (type >= BLOCK.HEADING1 && type <= BLOCK.HEADING9) {
    const level = type - BLOCK.HEADING1 + 1;
    const field = asRecord(block[`heading${level}`]);
    return `${'#'.repeat(level)} ${elementsText(field)}\n\n${renderChildren(
      block,
      blocks,
      images,
      visited,
      depth,
    )}`;
  }
  if (type === BLOCK.BULLET) {
    return listItem('-', elementsText(block.bullet), block, blocks, images, visited, depth);
  }
  if (type === BLOCK.ORDERED) {
    const field = asRecord(block.ordered);
    const sequence = asNumber(field?.sequence);
    const marker = sequence !== undefined ? `${sequence}.` : '1.';
    return listItem(marker, elementsText(field), block, blocks, images, visited, depth);
  }
  if (type === BLOCK.TODO) {
    const field = asRecord(block.todo);
    const marker = asBoolean(field?.done) ? '- [x]' : '- [ ]';
    return listItem(marker, elementsText(field), block, blocks, images, visited, depth);
  }
  if (type === BLOCK.CODE) {
    return renderCode(block.code) + renderChildren(block, blocks, images, visited, depth);
  }
  if (type === BLOCK.QUOTE) {
    const text = elementsText(block.quote);
    const child = renderChildren(block, blocks, images, visited, depth);
    return `${quoteLines(`${text}${child ? `\n${child}` : ''}`)}\n\n`;
  }
  if (type === BLOCK.CALLOUT) {
    const text = elementsText(block.callout);
    const child = renderChildren(block, blocks, images, visited, depth);
    return `> ${text ? `${text}\n` : ''}${child ? quoteLines(child) : ''}\n\n`;
  }
  if (type === BLOCK.DIVIDER) return '---\n\n';
  if (type === BLOCK.IMAGE) {
    const field = asRecord(block.image);
    const token = asString(field?.token);
    if (!token) return '';
    const caption = asString(asRecord(field?.caption)?.content);
    const image: DocxImageRef = {
      token,
      blockId,
      ...(caption ? { caption } : {}),
      ...(asNumber(field?.width) !== undefined ? { width: asNumber(field?.width) } : {}),
      ...(asNumber(field?.height) !== undefined ? { height: asNumber(field?.height) } : {}),
    };
    images.push(image);
    return `${docImagePlaceholder(image)}\n\n`;
  }
  if (type === BLOCK.FILE) {
    const field = asRecord(block.file);
    const token = asString(field?.file_token) ?? asString(field?.token);
    return token ? `[附件 file_token=${token}]\n\n` : '[附件]\n\n';
  }
  if (type === BLOCK.SHEET) {
    const token = asString(asRecord(block.sheet)?.token);
    return token ? `[电子表格 token=${token}]\n\n` : '[电子表格]\n\n';
  }
  if (type === BLOCK.BITABLE) {
    const token = asString(asRecord(block.bitable)?.token);
    return token ? `[多维表格 token=${token}]\n\n` : '[多维表格]\n\n';
  }
  if (type === BLOCK.MINDNOTE) {
    const token = asString(asRecord(block.mindnote)?.token);
    return token ? `[思维笔记 token=${token}]\n\n` : '[思维笔记]\n\n';
  }
  if (type === BLOCK.IFRAME) {
    const url = asString(asRecord(block.iframe)?.url);
    return url ? `[内嵌网页](${url})\n\n` : '[内嵌网页]\n\n';
  }
  if (type === BLOCK.DIAGRAM) {
    return '[流程图/UML]\n\n';
  }
  if (type === BLOCK.CHAT_CARD) return '[会话卡片]\n\n';
  if (type === BLOCK.TASK) {
    const taskId = asString(asRecord(block.task)?.task_id);
    return taskId ? `[任务 task_id=${taskId}]\n\n` : '[任务]\n\n';
  }
  if (type === BLOCK.LINK_PREVIEW) {
    return '[链接预览]\n\n';
  }
  if (type === BLOCK.TABLE) {
    return `${renderTable(block, blocks, images, visited, depth)}\n`;
  }
  if (type === BLOCK.WIDGET) return '[文档小组件]\n\n';
  if (type === BLOCK.VIEW) return '[视图]\n\n';

  // 未支持/空结构块不占上下文。
  return '';
}

function renderChildren(
  block: Raw,
  blocks: Map<string, Raw>,
  images: DocxImageRef[],
  visited: Set<string>,
  depth: number,
): string {
  const out: string[] = [];
  for (const id of childIds(block)) {
    const rendered = renderBlock(id, blocks, images, visited, depth + 1);
    if (rendered) out.push(rendered);
  }
  return out.join('');
}

function listItem(
  marker: string,
  text: string,
  block: Raw,
  blocks: Map<string, Raw>,
  images: DocxImageRef[],
  visited: Set<string>,
  depth: number,
): string {
  const child = renderChildren(block, blocks, images, visited, depth);
  const line = `${marker} ${text}\n`;
  if (!child.trim()) return line;
  return `${line}${child
    .split('\n')
    .filter((item, index, all) => item || index < all.length - 1)
    .map((item) => (item ? `  ${item}` : ''))
    .join('\n')}\n`;
}

function renderCode(field: unknown): string {
  const record = asRecord(field);
  const code = elementsRawText(record).replace(/\n+$/, '');
  const language = codeLanguage(asNumber(record?.language));
  const fence = code.includes('```') ? '~~~' : '```';
  return `${fence}${language}\n${code}\n${fence}\n\n`;
}

function renderTable(
  block: Raw,
  blocks: Map<string, Raw>,
  images: DocxImageRef[],
  visited: Set<string>,
  depth: number,
): string {
  const table = asRecord(block.table);
  const property = asRecord(table?.property);
  const cellIds = asArray(table?.cells)
    .map((item) => asString(item))
    .filter((item): item is string => Boolean(item));
  if (cellIds.length === 0) return '[表格]\n\n';

  let columnSize = asNumber(property?.column_size) ?? 0;
  let rowSize = asNumber(property?.row_size) ?? 0;
  if (columnSize <= 0 || rowSize <= 0) {
    columnSize = columnSize > 0 ? columnSize : Math.min(cellIds.length, 20);
    rowSize = Math.max(1, Math.ceil(cellIds.length / columnSize));
  }
  rowSize = Math.min(rowSize, 100);
  columnSize = Math.min(columnSize, 20);

  const rows: string[][] = [];
  for (let row = 0; row < rowSize; row++) {
    const cells: string[] = [];
    for (let column = 0; column < columnSize; column++) {
      const id = cellIds[row * columnSize + column];
      const cell = id ? blocks.get(id) : undefined;
      const text = cell ? inlineCell(cell, blocks, images, visited, depth + 1) : '';
      cells.push(escapeCell(text));
    }
    rows.push(cells);
  }
  if (rows.length === 0) return '[表格]\n\n';

  const header = rows[0] ?? [];
  const body = rows.slice(1);
  return [
    `| ${header.join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
    ...body.map((row) => `| ${row.join(' | ')} |`),
    '',
  ].join('\n');
}

function inlineCell(
  cell: Raw,
  blocks: Map<string, Raw>,
  images: DocxImageRef[],
  visited: Set<string>,
  depth: number,
): string {
  if (depth > 10) return '';
  const out: string[] = [];
  for (const id of childIds(cell)) {
    const block = blocks.get(id);
    if (!block || visited.has(id)) continue;
    const type = blockType(block);
    if (type === BLOCK.TEXT) out.push(elementsText(block.text));
    else if (type >= BLOCK.HEADING1 && type <= BLOCK.HEADING9) {
      out.push(elementsText(block[`heading${type - BLOCK.HEADING1 + 1}`]));
    } else if (type === BLOCK.BULLET) out.push(`- ${elementsText(block.bullet)}`);
    else if (type === BLOCK.ORDERED) out.push(elementsText(block.ordered));
    else if (type === BLOCK.TODO) {
      out.push(`${asBoolean(asRecord(block.todo)?.done) ? '[x]' : '[ ]'} ${elementsText(block.todo)}`);
    } else if (type === BLOCK.CODE) out.push(elementsRawText(block.code));
    else if (type === BLOCK.IMAGE) {
      const field = asRecord(block.image);
      const token = asString(field?.token);
      if (token) {
        const caption = asString(asRecord(field?.caption)?.content);
        const image: DocxImageRef = {
          token,
          blockId: id,
          ...(caption ? { caption } : {}),
        };
        images.push(image);
        out.push(docImagePlaceholder(image));
      }
    } else if (type === BLOCK.TABLE_CELL) {
      out.push(inlineCell(block, blocks, images, visited, depth + 1));
    } else {
      const nested = inlineCell(block, blocks, images, visited, depth + 1);
      if (nested) out.push(nested);
    }
  }
  return singleLine(out.filter(Boolean).join(' '), 400);
}

function elementsText(field: unknown): string {
  const record = asRecord(field);
  const elements = asArray(record?.elements);
  if (elements.length === 0) return asString(record?.text) ?? '';
  return elements.map(renderElement).join('');
}

function elementsRawText(field: unknown): string {
  const record = asRecord(field);
  const elements = asArray(record?.elements);
  if (elements.length === 0) return asString(record?.text) ?? '';
  return elements
    .map((item) => {
      const element = asRecord(item);
      const run = asRecord(element?.text_run);
      return asString(run?.content) ?? asString(element?.content) ?? '';
    })
    .join('');
}

function renderElement(value: unknown): string {
  const element = asRecord(value);
  if (!element) return '';
  const run = asRecord(element.text_run);
  if (run) return styledText(asString(run.content) ?? '', run.text_element_style);

  const user = asRecord(element.mention_user);
  if (user) {
    const id = asString(user.user_id);
    return id ? `@用户(${id})` : '@用户';
  }
  const doc = asRecord(element.mention_doc);
  if (doc) {
    const title = asString(doc.title) ?? '文档';
    const url = asString(doc.url);
    return url ? `[${title}](${url})` : `[${title}]`;
  }
  const equation = asRecord(element.equation);
  if (equation) {
    const content = asString(equation.content);
    return content ? `$${content}$` : '';
  }
  if (asRecord(element.reminder)) return '[提醒]';
  const file = asRecord(element.file);
  if (file) {
    const token = asString(file.file_token);
    return token ? `[附件 file_token=${token}]` : '[附件]';
  }
  if (asRecord(element.inline_block)) return '[内嵌内容]';
  return asString(element.content) ?? '';
}

function styledText(text: string, rawStyle: unknown): string {
  if (!text) return '';
  const style = asRecord(rawStyle);
  if (!style) return text;
  let result = text;
  if (asBoolean(style.inline_code)) result = `\`${result}\``;
  if (asBoolean(style.bold)) result = `**${result}**`;
  if (asBoolean(style.italic)) result = `*${result}*`;
  if (asBoolean(style.strikethrough)) result = `~~${result}~~`;
  if (asBoolean(style.underline)) result = `<u>${result}</u>`;
  const url = asString(asRecord(style.link)?.url);
  if (url) result = `[${result}](${url})`;
  return result;
}

export function docImagePlaceholder(image: DocxImageRef): string {
  const caption = image.caption?.trim();
  return `[图片${caption ? ` ${caption}` : ''} image_token=${image.token}]`;
}

function codeLanguage(value: number | undefined): string {
  if (value === undefined) return '';
  const language = CODE_LANGUAGES[value];
  return language ? language : '';
}

function paragraph(text: string): string {
  return text.trim() ? `${text.trim()}\n\n` : '';
}

function quoteLines(text: string): string {
  return text
    .split('\n')
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n');
}

function escapeCell(text: string): string {
  const value = singleLine(text, 300).replace(/\|/g, '\\|');
  return value || ' ';
}

function singleLine(text: string, maxChars: number): string {
  const value = text.replace(/\s+/g, ' ').trim();
  return value.length > maxChars ? `${value.slice(0, maxChars - 1)}…` : value;
}

function blockType(block: Raw): number {
  return asNumber(block.block_type) ?? 0;
}

function childIds(block: Raw): string[] {
  return asArray(block.children)
    .map((item) => asString(item))
    .filter((item): item is string => Boolean(item));
}

function asRecord(value: unknown): Raw | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Raw)
    : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function asBoolean(value: unknown): boolean {
  return value === true;
}
