import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PNG } from 'pngjs';
import { loadConfig } from '../src/config.js';
import { LarkApiError, type LarkHttpClient } from '../src/lark/client.js';
import { renderDocxBlocks } from '../src/links/docx.js';
import { LarkDocsApi } from '../src/links/feishu.js';
import { LinkService } from '../src/links/index.js';
import { classifyUrl, extractLinks } from '../src/links/urls.js';
import {
  decodeEntities,
  htmlToMarkdown,
  htmlToText,
  WebFetcher,
  type WebFetcherOptions,
} from '../src/links/web.js';
import { ImageFileStore } from '../src/utils/image-store.js';
import { Logger } from '../src/utils/log.js';

const silent = new Logger('error');

function pngBytes(width = 8, height = 8): Buffer {
  const png = new PNG({ width, height });
  png.data.fill(180);
  for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
  return PNG.sync.write(png);
}


function fakeHttp(
  routes: Record<
    string,
    (options: { path: string; query?: Record<string, unknown>; raw?: boolean }) => unknown
  >,
): LarkHttpClient {
  return {
    request: async (options: {
      path: string;
      query?: Record<string, unknown>;
      raw?: boolean;
    }) => {
      const handler = routes[options.path];
      if (!handler) throw new Error(`unexpected path ${options.path}`);
      return handler(options);
    },
  } as unknown as LarkHttpClient;
}

function webOptions(overrides: Partial<WebFetcherOptions> = {}): WebFetcherOptions {
  return {
    timeoutMs: 5000,
    maxBytes: 1024 * 1024,
    maxTextChars: 100_000,
    allowPrivateUrls: true,
    ...overrides,
  };
}

test('extracts normal URLs and classifies Feishu cloud documents', () => {
  const refs = extractLinks(
    '看这个 https://example.com/a?x=1。还有 https://acme.feishu.cn/docx/doxbcmEtbFrbbq10nPNu8gabcef ，' +
      '表格 https://acme.feishu.cn/sheets/sht123456?sheet=Q7PlXT，' +
      '多维表格 https://acme.feishu.cn/base/bascn123456?table=tblABC，' +
      '知识库 https://acme.feishu.cn/wiki/wikcn123456，' +
      '文件夹 https://acme.feishu.cn/drive/folder/fldcn123456',
  );
  assert.equal(refs.length, 6);
  assert.equal(refs[0]?.url, 'https://example.com/a?x=1');
  assert.equal(refs[0]?.kind, 'web');
  assert.deepEqual(
    refs.slice(1).map((ref) => [ref.kind, ref.token, ref.sheetId, ref.tableId]),
    [
      ['feishu-docx', 'doxbcmEtbFrbbq10nPNu8gabcef', undefined, undefined],
      ['feishu-sheet', 'sht123456', 'Q7PlXT', undefined],
      ['feishu-bitable', 'bascn123456', undefined, 'tblABC'],
      ['feishu-wiki', 'wikcn123456', undefined, undefined],
      ['feishu-folder', 'fldcn123456', undefined, undefined],
    ],
  );
});

test('keeps balanced parentheses and drops unmatched trailing punctuation', () => {
  const refs = extractLinks(
    'https://en.wikipedia.org/wiki/Foo_(bar), https://example.com/x).',
  );
  assert.equal(refs[0]?.url, 'https://en.wikipedia.org/wiki/Foo_(bar)');
  assert.equal(refs[1]?.url, 'https://example.com/x');
});

test('classifyUrl rejects non-http URLs and treats developer docs as web', () => {
  assert.equal(classifyUrl('mailto:a@b.com'), undefined);
  assert.equal(classifyUrl('javascript:alert(1)'), undefined);
  assert.equal(
    classifyUrl('https://open.feishu.cn/document/server-docs/docs/docx-v1/document/raw_content')?.kind,
    'web',
  );
});

test('htmlToText extracts title and readable text without scripts', () => {
  const html = `
    <html><head>
      <title>示例 &amp; 标题</title>
      <meta name="description" content="页面描述">
      <style>.x { color: red }</style>
    </head><body>
      <nav>导航</nav>
      <article>
        <h1>第一段</h1>
        <p>你好&nbsp;世界 &lt;测试&gt;</p>
        <script>alert('x')</script>
        <ul><li>甲</li><li>乙</li></ul>
      </article>
      <footer>页脚</footer>
    </body></html>`;
  const parsed = htmlToText(html);
  assert.equal(parsed.title, '示例 & 标题');
  assert.equal(parsed.description, '页面描述');
  assert.match(parsed.text, /第一段/);
  assert.match(parsed.text, /你好 世界 <测试>/);
  assert.match(parsed.text, /- 甲\n- 乙/);
  assert.doesNotMatch(parsed.text, /alert|color: red|导航|页脚/);
});

test('htmlToMarkdown keeps headings, code blocks, images and links', () => {
  const parsed = htmlToMarkdown(
    `
    <html><body>
      <article>
        <h2>安装</h2>
        <p>运行 <code>npm install</code>，参考 <a href="/docs">文档</a>。</p>
        <pre><code class="language-python">def main():
    print('hi')</code></pre>
        <img src="/images/demo.png" alt="演示图">
      </article>
    </body></html>`,
    'https://example.com/base/',
  );
  assert.match(parsed.text, /## 安装/);
  assert.match(parsed.text, /`npm install`/);
  assert.match(parsed.text, /\[文档\]\(https:\/\/example\.com\/docs\)/);
  assert.match(parsed.text, /```python\ndef main\(\):\n    print\('hi'\)\n```/);
  assert.match(parsed.text, /!\[演示图\]\(https:\/\/example\.com\/images\/demo\.png\)/);
  assert.deepEqual(parsed.images, [
    { url: 'https://example.com/images/demo.png', alt: '演示图' },
  ]);
});

test('htmlToMarkdown keeps dollar patterns and literal placeholder text in code blocks intact', () => {
  const parsed = htmlToMarkdown(
    `<html><body><article><pre><code>echo $&amp;$'$$ $1</code></pre><p>@@LARK_CODE_0@@ 说明文字</p></article></body></html>`,
  );
  assert.ok(parsed.text.includes("echo $&$'$$ $1"), parsed.text);
  assert.ok(parsed.text.includes('@@LARK_CODE_0@@ 说明文字'), parsed.text);
});

test('renderDocxBlocks preserves headings, code, images and tables', () => {
  const rendered = renderDocxBlocks([
    {
      block_id: 'page',
      block_type: 1,
      children: ['heading', 'code', 'image', 'table'],
    },
    {
      block_id: 'heading',
      block_type: 3,
      parent_id: 'page',
      heading1: {
        elements: [{ text_run: { content: '概览' } }],
      },
    },
    {
      block_id: 'code',
      block_type: 14,
      parent_id: 'page',
      code: {
        language: 49,
        elements: [{ text_run: { content: "print('hello')\n  print('world')" } }],
      },
    },
    {
      block_id: 'image',
      block_type: 26,
      parent_id: 'page',
      image: { token: 'imgdocABC', caption: { content: '架构图' } },
    },
    {
      block_id: 'table',
      block_type: 30,
      parent_id: 'page',
      table: {
        cells: ['cell_a', 'cell_b'],
        property: { row_size: 1, column_size: 2 },
      },
    },
    {
      block_id: 'cell_a',
      block_type: 31,
      parent_id: 'table',
      children: ['cell_a_text'],
    },
    {
      block_id: 'cell_a_text',
      block_type: 2,
      parent_id: 'cell_a',
      text: { elements: [{ text_run: { content: '名称' } }] },
    },
    {
      block_id: 'cell_b',
      block_type: 31,
      parent_id: 'table',
      children: ['cell_b_text'],
    },
    {
      block_id: 'cell_b_text',
      block_type: 2,
      parent_id: 'cell_b',
      text: { elements: [{ text_run: { content: '数量' } }] },
    },
  ]);
  assert.match(rendered.markdown, /# 概览/);
  assert.match(rendered.markdown, /```python\nprint\('hello'\)\n  print\('world'\)\n```/);
  assert.match(rendered.markdown, /\[图片 架构图 image_token=imgdocABC\]/);
  assert.match(rendered.markdown, /\| 名称 \| 数量 \|/);
  assert.deepEqual(
    rendered.images.map((image) => [image.token, image.caption]),
    [['imgdocABC', '架构图']],
  );
});

test('decodeEntities handles named and numeric entities', () => {
  assert.equal(decodeEntities('&amp;&lt;&gt;&#20320;&#x597d;&hellip;'), '&<>你好…');
});

test('WebFetcher follows redirects and extracts HTML', async () => {
  const calls: string[] = [];
  const fetchImpl = (async (input: URL | string) => {
    const url = String(input);
    calls.push(url);
    if (calls.length === 1) {
      return new Response('', { status: 302, headers: { location: '/next' } });
    }
    return new Response(
      '<html><head><title>最终页面</title></head><body><p>正文内容</p></body></html>',
      { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
    );
  }) as typeof fetch;

  const fetcher = new WebFetcher(webOptions({ fetchImpl }));
  const page = await fetcher.fetch('https://93.184.216.34/start');
  assert.equal(page.finalUrl, 'https://93.184.216.34/next');
  assert.equal(page.title, '最终页面');
  assert.match(page.text, /正文内容/);
  assert.deepEqual(calls, [
    'https://93.184.216.34/start',
    'https://93.184.216.34/next',
  ]);
});

test('WebFetcher rejects private addresses by default', async () => {
  const fetcher = new WebFetcher(webOptions({ allowPrivateUrls: false }));
  await assert.rejects(fetcher.fetch('http://127.0.0.1/admin'), /拒绝读取内网地址/);
});

test('WebFetcher reports unsupported binary content', async () => {
  const fetchImpl = (async () =>
    new Response('%PDF-1.4', {
      status: 200,
      headers: { 'content-type': 'application/pdf' },
    })) as typeof fetch;
  const fetcher = new WebFetcher(webOptions({ fetchImpl }));
  const page = await fetcher.fetch('https://93.184.216.34/file.pdf');
  assert.equal(page.text, '');
  assert.match(page.unsupported ?? '', /application\/pdf/);
});

test('LarkDocsApi reads docx, sheets, bitable and folder', async () => {
  const http = fakeHttp({
    '/docx/v1/documents/dox1/raw_content': () => ({ data: { content: '第一段\n第二段' } }),
    '/docx/v1/documents/dox1': () => ({ data: { document: { title: '测试文档' } } }),
    '/drive/v1/metas/batch_query': () => ({ data: { metas: [] } }),
    '/sheets/v3/spreadsheets/sht1/sheets/query': () => ({
      data: {
        sheets: [
          { sheet_id: 's1', title: 'Sheet1', index: 0, row_count: 10, column_count: 3 },
        ],
      },
    }),
    '/sheets/v3/spreadsheets/sht1': () => ({ data: { spreadsheet: { title: '销售表' } } }),
    '/sheets/v2/spreadsheets/sht1/values/s1!A1:C2': () => ({
      data: { valueRange: { range: 's1!A1:C2', values: [['月份', '金额'], ['一月', 10]] } },
    }),
    '/bitable/v1/apps/bas1': () => ({ data: { app: { name: 'CRM' } } }),
    '/bitable/v1/apps/bas1/tables': () => ({
      data: { items: [{ table_id: 'tbl1', name: '客户' }], has_more: false },
    }),
    '/bitable/v1/apps/bas1/tables/tbl1/records': () => ({
      data: {
        items: [{ record_id: 'rec1', fields: { 姓名: '张三', 状态: { text: '跟进中' } } }],
        total: 1,
        has_more: false,
      },
    }),
    '/drive/v1/files': () => ({
      data: {
        files: [{ token: 'f1', name: '资料.pdf', type: 'file' }],
        has_more: false,
      },
    }),
  });
  const docs = new LarkDocsApi(http, silent);

  const docx = await docs.getDocx('dox1');
  assert.equal(docx.title, '测试文档');
  assert.equal(docx.content, '第一段\n第二段');

  const sheet = await docs.getSpreadsheet('sht1');
  assert.equal(sheet.title, '销售表');
  assert.equal(sheet.sheets[0]?.sheetId, 's1');
  assert.equal(sheet.sheets[0]?.rowCount, 10);

  const values = await docs.readSheetRange('sht1', 's1!A1:C2');
  assert.deepEqual(values.values, [['月份', '金额'], ['一月', 10]]);

  const bitable = await docs.getBitable('bas1');
  assert.equal(bitable.name, 'CRM');
  assert.equal(bitable.tables[0]?.name, '客户');
  const records = await docs.listBitableRecords('bas1', 'tbl1');
  assert.equal(records.total, 1);
  assert.equal(records.items[0]?.fields['姓名'], '张三');

  const folder = await docs.listFolder('fld1');
  assert.equal(folder.files[0]?.name, '资料.pdf');
});

test('LinkService previews web pages and Feishu docs', async () => {
  const http = fakeHttp({
    '/docx/v1/documents/dox1/raw_content': () => ({ data: { content: '文档正文开头' } }),
    '/docx/v1/documents/dox1': () => ({ data: { document: { title: '测试文档' } } }),
    '/drive/v1/metas/batch_query': () => ({ data: { metas: [] } }),
  });
  const fetchImpl = (async () =>
    new Response(
      '<html><head><title>示例网页</title></head><body><article><p>网页正文内容</p></article></body></html>',
      { status: 200, headers: { 'content-type': 'text/html' } },
    )) as typeof fetch;
  const config = loadConfig({
    LARK_APP_ID: 'cli_test',
    LARK_APP_SECRET: 'secret',
    PI_MODEL: 'test',
    PI_BASE_URL: 'https://example.com/v1',
    PI_API_KEY: 'key',
  }).links;
  const service = new LinkService({ http, config, logger: silent, fetchImpl });
  const refs = extractLinks(
    '看看 https://acme.feishu.cn/docx/dox1 和 https://93.184.216.34/page',
  );
  const preview = await service.previewRefs(refs, { maxChars: 100 });
  assert.match(preview, /\[链接内容\]/);
  assert.match(preview, /飞书文档《测试文档》/);
  assert.match(preview, /预览：文档正文开头/);
  assert.match(preview, /网页《示例网页》/);
  assert.match(preview, /摘要：网页正文内容/);
  assert.match(preview, /lark_read_url/);
});

test('LinkService reads docx with offset and renders a sheet table', async () => {
  const http = fakeHttp({
    '/docx/v1/documents/dox1/raw_content': () => ({
      data: { content: '0123456789'.repeat(100) },
    }),
    '/docx/v1/documents/dox1': () => ({ data: { document: { title: '数字' } } }),
    '/drive/v1/metas/batch_query': () => ({ data: { metas: [] } }),
    '/sheets/v3/spreadsheets/sht1/sheets/query': () => ({
      data: {
        sheets: [
          { sheet_id: 's1', title: '数据', index: 0, row_count: 120, column_count: 2 },
        ],
      },
    }),
    '/sheets/v3/spreadsheets/sht1': () => ({ data: { spreadsheet: { title: '表' } } }),
    '/sheets/v2/spreadsheets/sht1/values/s1!A1:B100': () => ({
      data: {
        valueRange: {
          range: 's1!A1:B100',
          values: [
            ['名称', '数量'],
            ['苹果', 3],
          ],
        },
      },
    }),
  });
  const config = loadConfig({
    LARK_APP_ID: 'cli_test',
    LARK_APP_SECRET: 'secret',
    PI_MODEL: 'test',
    PI_BASE_URL: 'https://example.com/v1',
    PI_API_KEY: 'key',
  }).links;
  const service = new LinkService({ http, config, logger: silent });

  const doc = await service.read('https://acme.feishu.cn/docx/dox1', {
    offset: 2,
    maxChars: 500,
  });
  assert.match(doc.text, /^飞书文档《数字》/);
  assert.match(doc.text, /23456789/);
  assert.deepEqual(doc.next, { offset: 502 });

  const sheet = await service.read('https://acme.feishu.cn/sheets/sht1');
  assert.match(sheet.text, /飞书电子表格《表》/);
  assert.match(sheet.text, /\| 名称 \| 数量 \|/);
  assert.match(sheet.text, /\| 苹果 \| 3 \|/);
  assert.deepEqual(sheet.next, { range: 's1!A101:B120' });
});

test('LinkService downloads docx images and replaces placeholders', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-link-test-'));
  try {
    const http = fakeHttp({
      '/docx/v1/documents/dox1': () => ({ data: { document: { title: '图文' } } }),
      '/drive/v1/metas/batch_query': () => ({ data: { metas: [] } }),
      '/docx/v1/documents/dox1/blocks': () => ({
        data: {
          items: [
            { block_id: 'page', block_type: 1, children: ['img'] },
            {
              block_id: 'img',
              block_type: 26,
              parent_id: 'page',
              image: { token: 'imgdocABC', caption: { content: '架构图' } },
            },
          ],
          has_more: false,
        },
      }),
      '/drive/v1/medias/imgdocABC/download': () =>
        new Response(pngBytes(), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
    });
    const config = loadConfig({
      LARK_APP_ID: 'cli_test',
      LARK_APP_SECRET: 'secret',
      PI_MODEL: 'test',
      PI_BASE_URL: 'https://example.com/v1',
      PI_API_KEY: 'key',
    }).links;
    const images = new ImageFileStore({ dir });
    const service = new LinkService({ http, config, logger: silent, images });
    const result = await service.read('https://acme.feishu.cn/docx/dox1');

    assert.match(result.text, /!\[架构图\]\(/);
    assert.equal(result.images?.length, 1);
    const file = result.images?.[0];
    assert.ok(file);
    assert.equal(file.mimeType, 'image/png');
    assert.ok((await stat(file.path)).isFile());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('LinkService turns an image URL into a local file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-link-test-'));
  try {
    const fetchImpl = (async () =>
      new Response(pngBytes(), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      })) as typeof fetch;
    const config = loadConfig({
      LARK_APP_ID: 'cli_test',
      LARK_APP_SECRET: 'secret',
      PI_MODEL: 'test',
      PI_BASE_URL: 'https://example.com/v1',
      PI_API_KEY: 'key',
    }).links;
    const images = new ImageFileStore({ dir });
    const service = new LinkService({
      http: fakeHttp({}),
      config,
      logger: silent,
      images,
      fetchImpl,
    });
    const result = await service.read('https://93.184.216.34/pic.png');
    assert.match(result.text, /图片已保存到本地：/);
    assert.equal(result.images?.length, 1);
    const file = result.images?.[0];
    assert.ok(file);
    assert.ok((await stat(file.path)).isFile());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('LinkService preview reports permission errors without throwing', async () => {
  const http = fakeHttp({
    '/docx/v1/documents/dox1/raw_content': () => {
      throw new LarkApiError('forbidden', { status: 403, code: 99991672 });
    },
    '/docx/v1/documents/dox1': () => ({ data: {} }),
    '/drive/v1/metas/batch_query': () => ({ data: { metas: [] } }),
  });
  const config = loadConfig({
    LARK_APP_ID: 'cli_test',
    LARK_APP_SECRET: 'secret',
    PI_MODEL: 'test',
    PI_BASE_URL: 'https://example.com/v1',
    PI_API_KEY: 'key',
  }).links;
  const service = new LinkService({ http, config, logger: silent });
  const preview = await service.previewRefs(
    extractLinks('https://acme.feishu.cn/docx/dox1'),
  );
  assert.match(preview, /应用无权访问该飞书文档/);
  assert.match(preview, /添加为协作者/);
});
