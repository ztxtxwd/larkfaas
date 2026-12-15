import type { LarkHttpClient, LarkQuery } from '../lark/client.js';
import type { Logger } from '../utils/log.js';
import { renderDocxBlocks, type DocxImageRef } from './docx.js';
import { readBodyLimited } from './web.js';

export type FeishuDocType =
  | 'docx'
  | 'doc'
  | 'sheet'
  | 'bitable'
  | 'file'
  | 'folder'
  | 'mindnote'
  | 'slides';

export interface FeishuDocMeta {
  token: string;
  type: string;
  title?: string;
  url?: string;
}

export interface FeishuDocx {
  title?: string;
  /** blocks 接口可用时是 Markdown；否则退回 raw_content 纯文本。 */
  content: string;
  format: 'markdown' | 'text';
  images: DocxImageRef[];
}

export interface FeishuLegacyDoc {
  title?: string;
  content: string;
  format: 'text';
  images: DocxImageRef[];
}

export interface FeishuSheet {
  sheetId: string;
  title: string;
  index: number;
  hidden: boolean;
  rowCount: number;
  columnCount: number;
}

export interface FeishuSpreadsheet {
  token: string;
  title?: string;
  sheets: FeishuSheet[];
}

export interface FeishuTable {
  tableId: string;
  name: string;
  revision?: number;
}

export interface FeishuBitable {
  token: string;
  name?: string;
  tables: FeishuTable[];
}

export interface FeishuRecord {
  recordId: string;
  fields: Record<string, unknown>;
}

export interface FeishuRecordPage {
  items: FeishuRecord[];
  total?: number;
  hasMore: boolean;
  pageToken?: string;
}

export interface FeishuDriveFile {
  token: string;
  name: string;
  type: string;
  url?: string;
  modifiedTime?: string;
  parentToken?: string;
  shortcutType?: string;
  shortcutToken?: string;
}

export interface FeishuFolderPage {
  files: FeishuDriveFile[];
  hasMore: boolean;
  nextPageToken?: string;
}

export interface FeishuWikiNode {
  nodeToken: string;
  objToken: string;
  objType: string;
  title?: string;
  spaceId?: string;
}

type Raw = Record<string, unknown>;

function asRecord(value: unknown): Raw | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Raw)
    : undefined;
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

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** 电子表格 range 里常见 `!`、`:` 和空格；只转义 URL 路径里不安全的字符。 */
function encodeRange(range: string): string {
  return [...range]
    .map((char) => (/[A-Za-z0-9_\-!:$.,]/.test(char) ? char : encodeURIComponent(char)))
    .join('');
}

/**
 * 飞书云文档读取。
 *
 * 所有请求都用 tenant_access_token；文档本身还需要把机器人应用加为协作者
 * （或开放组织内可读），否则飞书会返回 403 / 99991672。
 */
export class LarkDocsApi {
  constructor(
    private readonly http: LarkHttpClient,
    private readonly logger: Logger,
    private readonly timeoutMs = 15_000,
  ) {}

  private request<T>(options: {
    method: 'GET' | 'POST';
    path: string;
    query?: LarkQuery;
    json?: unknown;
  }): Promise<T> {
    return this.http.request<T>({ ...options, timeoutMs: this.timeoutMs });
  }

  /** 用云空间元数据接口拿标题；失败时返回 undefined，不影响正文读取。 */
  async getMeta(token: string, type: string): Promise<FeishuDocMeta | undefined> {
    try {
      const response = await this.request<{ data?: { metas?: unknown[] } }>({
        method: 'POST',
        path: '/drive/v1/metas/batch_query',
        json: {
          request_docs: [{ doc_token: token, doc_type: type }],
          with_url: true,
        },
      });
      const meta = asRecord(asArray(response.data?.metas)[0]);
      if (!meta) return undefined;
      return {
        token,
        type,
        ...(asString(meta.title) ? { title: asString(meta.title) } : {}),
        ...(asString(meta.url) ? { url: asString(meta.url) } : {}),
      };
    } catch (error) {
      this.logger.debug('feishu doc meta failed', {
        token,
        type,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  async getDocx(token: string): Promise<FeishuDocx> {
    const [info, meta] = await Promise.all([
      this.getDocxTitle(token).catch(() => undefined),
      this.getMeta(token, 'docx'),
    ]);
    const title = info ?? meta?.title;

    // blocks 接口保留标题/列表/代码块/表格/图片；失败时退回纯文本。
    try {
      const blocks = await this.listDocxBlocks(token);
      if (blocks.length > 0) {
        const rendered = renderDocxBlocks(blocks);
        if (rendered.markdown.trim()) {
          return {
            ...(title ? { title } : {}),
            content: rendered.markdown,
            format: 'markdown',
            images: rendered.images,
          };
        }
      }
    } catch (error) {
      this.logger.debug('docx blocks failed, falling back to raw content', {
        token,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const raw = await this.request<{ data?: { content?: string } }>({
      method: 'GET',
      path: `/docx/v1/documents/${encodeURIComponent(token)}/raw_content`,
      query: { lang: 0 },
    });
    return {
      ...(title ? { title } : {}),
      content: asString(raw.data?.content) ?? '',
      format: 'text',
      images: [],
    };
  }

  private async getDocxTitle(token: string): Promise<string | undefined> {
    const response = await this.request<{
      data?: { document?: { title?: string } };
    }>({
      method: 'GET',
      path: `/docx/v1/documents/${encodeURIComponent(token)}`,
    });
    return asString(response.data?.document?.title);
  }

  private async listDocxBlocks(token: string): Promise<unknown[]> {
    const items: unknown[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 20; page++) {
      const response = await this.request<{
        data?: { items?: unknown[]; has_more?: boolean; page_token?: string };
      }>({
        method: 'GET',
        path: `/docx/v1/documents/${encodeURIComponent(token)}/blocks`,
        query: {
          page_size: 500,
          document_revision_id: -1,
          user_id_type: 'open_id',
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      items.push(...asArray(response.data?.items));
      if (!response.data?.has_more || !asString(response.data.page_token)) break;
      pageToken = asString(response.data.page_token);
    }
    return items;
  }

  /** 下载文档里的图片/附件素材。调用方负责限制大小。 */
  async downloadMedia(
    fileToken: string,
    maxBytes: number,
  ): Promise<{ buffer: Buffer; contentType?: string }> {
    const response = await this.http.request({
      method: 'GET',
      path: `/drive/v1/medias/${encodeURIComponent(fileToken)}/download`,
      raw: true,
      timeoutMs: Math.max(this.timeoutMs, 30_000),
    });
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`素材过大（${declared}B > ${maxBytes}B）`);
    }
    return {
      buffer: await readBodyLimited(response, maxBytes, '素材'),
      ...(response.headers.get('content-type')
        ? { contentType: response.headers.get('content-type') ?? undefined }
        : {}),
    };
  }

  async getLegacyDoc(token: string): Promise<FeishuLegacyDoc> {
    const [raw, meta] = await Promise.all([
      this.request<{ data?: { content?: string } }>({
        method: 'GET',
        path: `/doc/v2/${encodeURIComponent(token)}/raw_content`,
      }),
      this.getMeta(token, 'doc'),
    ]);
    return {
      ...(meta?.title ? { title: meta.title } : {}),
      content: asString(raw.data?.content) ?? '',
      format: 'text',
      images: [],
    };
  }

  async getSpreadsheet(token: string): Promise<FeishuSpreadsheet> {
    const [query, info] = await Promise.all([
      this.request<{ data?: { sheets?: unknown[] } }>({
        method: 'GET',
        path: `/sheets/v3/spreadsheets/${encodeURIComponent(token)}/sheets/query`,
      }),
      this.request<{ data?: { spreadsheet?: { title?: string } } }>({
        method: 'GET',
        path: `/sheets/v3/spreadsheets/${encodeURIComponent(token)}`,
      }).catch(() => undefined),
    ]);

    const sheets = asArray(query.data?.sheets)
      .map((item, fallbackIndex): FeishuSheet | undefined => {
        const sheet = asRecord(item);
        if (!sheet) return undefined;
        const sheetId = asString(sheet.sheet_id);
        if (!sheetId) return undefined;
        const grid = asRecord(sheet.grid_properties);
        const title = asString(sheet.title) ?? sheetId;
        return {
          sheetId,
          title,
          index: asNumber(sheet.index) ?? fallbackIndex,
          hidden: asBoolean(sheet.hidden) ?? false,
          rowCount: asNumber(sheet.row_count) ?? asNumber(grid?.row_count) ?? 0,
          columnCount:
            asNumber(sheet.column_count) ?? asNumber(grid?.column_count) ?? 0,
        };
      })
      .filter((sheet): sheet is FeishuSheet => Boolean(sheet))
      .sort((a, b) => a.index - b.index);

    return {
      token,
      ...(asString(info?.data?.spreadsheet?.title)
        ? { title: asString(info?.data?.spreadsheet?.title) }
        : {}),
      sheets,
    };
  }

  async readSheetRange(
    token: string,
    range: string,
  ): Promise<{ range: string; values: unknown[][] }> {
    const response = await this.request<{
      data?: { valueRange?: { range?: string; values?: unknown[][] } };
    }>({
      method: 'GET',
      path: `/sheets/v2/spreadsheets/${encodeURIComponent(token)}/values/${encodeRange(range)}`,
      query: {
        valueRenderOption: 'ToString',
        dateTimeRenderOption: 'FormattedString',
        user_id_type: 'open_id',
      },
    });
    const valueRange = response.data?.valueRange;
    return {
      range: asString(valueRange?.range) ?? range,
      values: Array.isArray(valueRange?.values) ? valueRange.values : [],
    };
  }

  async getBitable(token: string): Promise<FeishuBitable> {
    const [info, tables] = await Promise.all([
      this.request<{ data?: { app?: { name?: string } } }>({
        method: 'GET',
        path: `/bitable/v1/apps/${encodeURIComponent(token)}`,
      }).catch(() => undefined),
      this.listBitableTables(token),
    ]);
    return {
      token,
      ...(asString(info?.data?.app?.name) ? { name: asString(info?.data?.app?.name) } : {}),
      tables,
    };
  }

  private async listBitableTables(token: string): Promise<FeishuTable[]> {
    const tables: FeishuTable[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 5; page++) {
      const response = await this.request<{
        data?: {
          items?: unknown[];
          has_more?: boolean;
          page_token?: string;
        };
      }>({
        method: 'GET',
        path: `/bitable/v1/apps/${encodeURIComponent(token)}/tables`,
        query: {
          page_size: 100,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      for (const item of asArray(response.data?.items)) {
        const table = asRecord(item);
        const tableId = asString(table?.table_id);
        if (!table || !tableId) continue;
        tables.push({
          tableId,
          name: asString(table.name) ?? tableId,
          ...(asNumber(table.revision) !== undefined
            ? { revision: asNumber(table.revision) }
            : {}),
        });
      }
      if (!response.data?.has_more || !asString(response.data.page_token)) break;
      pageToken = asString(response.data.page_token);
    }
    return tables;
  }

  async listBitableRecords(
    token: string,
    tableId: string,
    options: { pageToken?: string; pageSize?: number } = {},
  ): Promise<FeishuRecordPage> {
    const pageSize = Math.max(1, Math.min(500, Math.floor(options.pageSize ?? 50)));
    const response = await this.request<{
      data?: {
        items?: unknown[];
        total?: number;
        has_more?: boolean;
        page_token?: string;
      };
    }>({
      method: 'GET',
      path: `/bitable/v1/apps/${encodeURIComponent(token)}/tables/${encodeURIComponent(tableId)}/records`,
      query: {
        page_size: pageSize,
        user_id_type: 'open_id',
        ...(options.pageToken ? { page_token: options.pageToken } : {}),
      },
    });
    const items = asArray(response.data?.items)
      .map((item): FeishuRecord | undefined => {
        const record = asRecord(item);
        const recordId = asString(record?.record_id);
        if (!record || !recordId) return undefined;
        const fields = asRecord(record.fields) ?? {};
        return { recordId, fields };
      })
      .filter((record): record is FeishuRecord => Boolean(record));

    return {
      items,
      ...(asNumber(response.data?.total) !== undefined
        ? { total: asNumber(response.data?.total) }
        : {}),
      hasMore: Boolean(response.data?.has_more),
      ...(asString(response.data?.page_token)
        ? { pageToken: asString(response.data?.page_token) }
        : {}),
    };
  }

  async listFolder(
    folderToken: string,
    options: { pageToken?: string; pageSize?: number } = {},
  ): Promise<FeishuFolderPage> {
    const pageSize = Math.max(1, Math.min(200, Math.floor(options.pageSize ?? 50)));
    const response = await this.request<{
      data?: {
        files?: unknown[];
        has_more?: boolean;
        next_page_token?: string;
      };
    }>({
      method: 'GET',
      path: '/drive/v1/files',
      query: {
        folder_token: folderToken,
        page_size: pageSize,
        ...(options.pageToken ? { page_token: options.pageToken } : {}),
      },
    });
    const files = asArray(response.data?.files)
      .map((item): FeishuDriveFile | undefined => {
        const file = asRecord(item);
        const token = asString(file?.token);
        if (!file || !token) return undefined;
        const shortcut = asRecord(file.shortcut_info);
        return {
          token,
          name: asString(file.name) ?? token,
          type: asString(file.type) ?? 'file',
          ...(asString(file.url) ? { url: asString(file.url) } : {}),
          ...(asString(file.modified_time)
            ? { modifiedTime: asString(file.modified_time) }
            : {}),
          ...(asString(file.parent_token) ? { parentToken: asString(file.parent_token) } : {}),
          ...(asString(shortcut?.target_type)
            ? { shortcutType: asString(shortcut?.target_type) }
            : {}),
          ...(asString(shortcut?.target_token)
            ? { shortcutToken: asString(shortcut?.target_token) }
            : {}),
        };
      })
      .filter((file): file is FeishuDriveFile => Boolean(file));

    return {
      files,
      hasMore: Boolean(response.data?.has_more),
      ...(asString(response.data?.next_page_token)
        ? { nextPageToken: asString(response.data?.next_page_token) }
        : {}),
    };
  }

  async getFolderName(folderToken: string): Promise<string | undefined> {
    const response = await this.request<{ data?: { name?: string } }>({
      method: 'GET',
      path: `/drive/explorer/v2/folder/${encodeURIComponent(folderToken)}/meta`,
    });
    return asString(response.data?.name);
  }

  async getFileMeta(token: string): Promise<FeishuDocMeta | undefined> {
    return this.getMeta(token, 'file');
  }

  async resolveWiki(nodeToken: string): Promise<FeishuWikiNode> {
    const response = await this.request<{
      data?: { node?: Raw };
    }>({
      method: 'GET',
      path: '/wiki/v2/spaces/get_node',
      query: { token: nodeToken },
    });
    const node = asRecord(response.data?.node);
    if (!node) throw new Error('没有找到知识库节点');
    const objToken = asString(node.obj_token);
    const objType = asString(node.obj_type);
    if (!objToken || !objType) {
      throw new Error('知识库节点没有返回可读取的文档信息');
    }
    return {
      nodeToken: asString(node.node_token) ?? nodeToken,
      objToken,
      objType,
      ...(asString(node.title) ? { title: asString(node.title) } : {}),
      ...(asString(node.space_id) ? { spaceId: asString(node.space_id) } : {}),
    };
  }
}
