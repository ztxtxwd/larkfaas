import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PNG } from 'pngjs';
import { loadConfig } from '../src/config.js';
import { createLarkTools, type ToolDeps } from '../src/agent/tools.js';
import type { ReplySender } from '../src/agent/reply.js';
import type { Lark, LarkMessage } from '../src/lark/index.js';
import type { LinkService } from '../src/links/index.js';
import { FileFileStore } from '../src/utils/file-store.js';
import { ImageFileStore } from '../src/utils/image-store.js';
import { Logger } from '../src/utils/log.js';

const baseEnv = {
  LARK_APP_ID: 'cli_test',
  LARK_APP_SECRET: 'secret',
  PI_MODEL: 'test-model',
  PI_BASE_URL: 'http://127.0.0.1:1/v1',
  PI_API_KEY: 'key',
};

function pngBytes(width = 16, height = 16): Buffer {
  const png = new PNG({ width, height });
  png.data.fill(200);
  for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
  return PNG.sync.write(png);
}

function imageMessage(messageId: string, imageKey: string): LarkMessage {
  return {
    messageId,
    chatId: 'oc_test',
    chatType: 'p2p',
    msgType: 'image',
    content: JSON.stringify({ image_key: imageKey }),
    createTime: Date.now(),
    sender: { id: 'ou_user', idType: 'open_id', senderType: 'user' },
    mentions: [],
  };
}

function makeDeps(options: {
  dir: string;
  input: Array<'text' | 'image'>;
  downloadById: () => Promise<{ buffer: Buffer; contentType: string }>;
  downloadByResource?: () => Promise<{ buffer: Buffer; contentType: string }>;
  message?: LarkMessage;
  onSend?: (message: { msgType: string; content: unknown }) => void;
  links?: LinkService;
  allowCrossChat?: boolean;
  knownMediaKeys?: Set<string>;
  issuedMediaPaths?: Set<string>;
}): ToolDeps {
  const message = options.message ?? imageMessage('om_1', 'img_1');
  const lark = {
    im: {
      getMessage: async (messageId: string) => [
        { ...message, messageId },
      ],
      downloadImageByKey: options.downloadById,
      downloadResource: options.downloadByResource ?? (async () => {
        throw new Error('message resource fallback should not be used');
      }),
      uploadImage: async () => 'img_uploaded',
      uploadFile: async () => 'file_uploaded',
      sendToChat: async (chatId: string, outbound: { msgType: string; content: unknown }) => {
        options.onSend?.(outbound);
        return { messageId: 'om_sent', chatId };
      },
      replyMessage: async (
        messageId: string,
        input: { message: { msgType: string; content: unknown } },
      ) => {
        options.onSend?.(input.message);
        return { messageId: 'om_sent', chatId: 'oc_test', threadId: undefined };
      },
    },
  } as unknown as Lark;
  const config = loadConfig({
    ...baseEnv,
    LARK_IMAGE_DIR: options.dir,
    ...(options.allowCrossChat === false ? { LARK_ALLOW_CROSS_CHAT: 'false' } : {}),
  });
  config.model.input = options.input;
  return {
    lark,
    config,
    images: new ImageFileStore({ dir: options.dir }),
    files: new FileFileStore({ dir: options.dir }),
    ...(options.links ? { links: options.links } : {}),
    knownMediaKeys: options.knownMediaKeys ?? new Set<string>(),
    issuedMediaPaths: options.issuedMediaPaths ?? new Set<string>(),
    logger: new Logger('error'),
    botName: 'test-bot',
    getContext: () => ({
      chatId: 'oc_test',
      messageId: 'om_1',
      replySender: { noteToolSent: () => undefined } as unknown as ReplySender,
    }),
    resolveNames: async () => new Map(),
  };
}

test('lark_read_image downloads, stores and returns a local path', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-tools-test-'));
  try {
    const tools = createLarkTools(
      makeDeps({ dir, input: ['text', 'image'], downloadById: async () => ({ buffer: pngBytes(), contentType: 'image/png' }) }),
    );
    const tool = tools.find((item) => item.name === 'lark_read_image');
    assert.ok(tool);
    const result = await tool.execute('call_1', { image_key: 'img_1' });
    const text = result.content
      .filter((block) => block.type === 'text')
      .map((block) => (block as { text: string }).text)
      .join('\n');
    assert.match(text, /图片已保存到本地：/);
    const match = /(\/\S+?\.png)/.exec(text);
    assert.ok(match?.[1], text);
    const info = await stat(match[1]);
    assert.ok(info.isFile());
    assert.ok(result.content.some((block) => block.type === 'image'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('lark_read_image works without vision and falls back to message resource', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-tools-test-'));
  try {
    const tools = createLarkTools(
      makeDeps({
        dir,
        input: ['text'],
        downloadById: async () => {
          throw new Error('image_key endpoint unavailable');
        },
        downloadByResource: async () => ({ buffer: pngBytes(), contentType: 'image/png' }),
      }),
    );
    const tool = tools.find((item) => item.name === 'lark_read_image');
    assert.ok(tool);
    const result = await tool.execute('call_2', { image_key: 'img_1' });
    assert.equal(result.content.some((block) => block.type === 'image'), false);
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    const match = /(\/\S+?\.png)/.exec(text);
    assert.ok(match?.[1], text);
    assert.ok((await readFile(match[1])).length > 0);
    assert.ok(result.details && typeof result.details === 'object');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('lark_read_file downloads a text file and returns its content', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-tools-test-'));
  try {
    const message: LarkMessage = {
      ...imageMessage('om_file', 'unused'),
      msgType: 'file',
      content: JSON.stringify({ file_key: 'file_1', file_name: 'notes.txt' }),
    };
    const tools = createLarkTools(
      makeDeps({
        dir,
        input: ['text'],
        message,
        downloadById: async () => {
          throw new Error('not an image');
        },
        downloadByResource: async () => ({
          buffer: Buffer.from('第一行\n第二行'.repeat(20)),
          contentType: 'text/plain',
        }),
      }),
    );
    const tool = tools.find((item) => item.name === 'lark_read_file');
    assert.ok(tool);
    const result = await tool.execute('call_file', {});
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    assert.match(text, /文件已保存到本地：/);
    assert.match(text, /第一行/);
    const match = /文件已保存到本地：(\S+?)（/.exec(text);
    assert.ok(match?.[1], text);
    assert.ok((await stat(match[1])).isFile());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('lark_send_message renders mentions and requires their position in text', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-tools-test-'));
  try {
    const sent: Array<{ msgType: string; content: unknown }> = [];
    const tools = createLarkTools(
      makeDeps({
        dir,
        input: ['text'],
        downloadById: async () => ({ buffer: pngBytes(), contentType: 'image/png' }),
        onSend: (message) => sent.push(message),
      }),
    );
    const tool = tools.find((item) => item.name === 'lark_send_message');
    assert.ok(tool);
    await tool.execute('call_mention', {
      text: '欢迎 @张三 加入',
      mentions: [{ name: '张三', open_id: 'ou_zhang' }],
      chat_id: 'oc_test',
    });
    assert.equal(sent[0]?.msgType, 'text');
    assert.deepEqual(sent[0]?.content, {
      text: '欢迎 <at user_id="ou_zhang">张三</at> 加入',
    });

    await tool.execute('call_markdown', {
      markdown: '请 @张三 看下',
      mentions: [{ name: '张三', open_id: 'ou_zhang' }],
      chat_id: 'oc_test',
    });
    assert.equal(sent[1]?.msgType, 'interactive');
    const card = sent[1]?.content as { body: { elements: Array<{ content: string }> } };
    assert.equal(card.body.elements[0]?.content, '请 <at id=ou_zhang></at> 看下');

    await assert.rejects(
      tool.execute('call_missing', {
        text: '欢迎加入',
        mentions: [{ name: '张三', open_id: 'ou_zhang' }],
        chat_id: 'oc_test',
      }),
      /没有找到 @张三/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('lark_send_message materializes native post media and normalizes nodes', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-tools-test-'));
  try {
    const imagePath = path.join(dir, 'inline.png');
    const videoPath = path.join(dir, 'clip.mp4');
    await writeFile(imagePath, pngBytes());
    await writeFile(videoPath, Buffer.alloc(32));
    const sent: Array<{ msgType: string; content: unknown }> = [];
    const tools = createLarkTools(
      makeDeps({
        dir,
        input: ['text'],
        downloadById: async () => ({ buffer: pngBytes(), contentType: 'image/png' }),
        onSend: (message) => sent.push(message),
      }),
    );
    const tool = tools.find((item) => item.name === 'lark_send_message');
    assert.ok(tool);

    await tool.execute('call_post', {
      type: 'post',
      title: '图文',
      content: {
        zh_cn: {
          content: [
            [
              { tag: 'text', text: '看 ' },
              { tag: 'a', text: '链接', url: 'https://example.com' },
            ],
            [{ tag: 'img', src: imagePath }],
            [{ tag: 'media', path: videoPath, cover: imagePath }],
            [{ tag: 'code_block', lang: 'PYTHON', code: 'print(1)' }],
            [{ tag: 'at', open_id: 'ou_zhang' }],
            [{ tag: 'md', text: `看图 ![截图](${imagePath})` }],
          ],
        },
      },
      chat_id: 'oc_test',
    });

    assert.equal(sent[0]?.msgType, 'post');
    const content = sent[0]?.content as {
      zh_cn: { title?: string; content: Array<Array<Record<string, unknown>>> };
    };
    assert.equal(content.zh_cn.title, '图文');
    const nodes = content.zh_cn.content.flat();
    assert.equal(nodes.find((node) => node.tag === 'img')?.image_key, 'img_uploaded');
    assert.equal(nodes.find((node) => node.tag === 'media')?.file_key, 'file_uploaded');
    assert.equal(nodes.find((node) => node.tag === 'media')?.image_key, 'img_uploaded');
    assert.equal(nodes.find((node) => node.tag === 'a')?.href, 'https://example.com');
    assert.equal(nodes.find((node) => node.tag === 'code_block')?.text, 'print(1)');
    assert.equal(nodes.find((node) => node.tag === 'code_block')?.language, 'PYTHON');
    assert.equal(nodes.find((node) => node.tag === 'at')?.user_id, 'ou_zhang');
    assert.equal(nodes.find((node) => node.tag === 'img')?.src, undefined);
    assert.match(
      String(nodes.find((node) => node.tag === 'md')?.text),
      /!\[截图\]\(img_uploaded\)/,
    );

    await tool.execute('call_system', {
      type: 'system',
      content: {
        type: 'divider',
        params: { divider_text: { text: '新话题' } },
        options: { need_rollup: true },
      },
      chat_id: 'oc_test',
    });
    assert.equal(sent[1]?.msgType, 'system');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('lark_read_url is registered and forwards pagination options', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-tools-test-'));
  try {
    const calls: Array<{ url: string; options: Record<string, unknown> }> = [];
    const links = {
      read: async (url: string, options: Record<string, unknown>) => {
        calls.push({ url, options });
        return {
          text: '链接全文',
          url,
          kind: 'web',
          title: '示例',
          details: { totalChars: 10 },
          next: { offset: 5 },
        };
      },
    } as unknown as LinkService;
    const tools = createLarkTools(
      makeDeps({
        dir,
        input: ['text'],
        downloadById: async () => ({ buffer: pngBytes(), contentType: 'image/png' }),
        links,
      }),
    );
    const tool = tools.find((item) => item.name === 'lark_read_url');
    assert.ok(tool);
    const result = await tool.execute('call_link', {
      url: 'https://example.com/article',
      offset: 2,
      max_chars: 1000,
      page_token: 'page_2',
    });
    assert.deepEqual(calls, [
      {
        url: 'https://example.com/article',
        options: { offset: 2, maxChars: 1000, pageToken: 'page_2' },
      },
    ]);
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    assert.match(text, /链接全文/);
    assert.deepEqual(result.details?.next, { offset: 5 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('lark_read_url returns document images to vision models', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-tools-test-'));
  try {
    const imagePath = path.join(dir, 'doc-image.png');
    await writeFile(imagePath, pngBytes());
    const links = {
      read: async (url: string) => ({
        text: '文档正文\n\n![架构图](/tmp/doc-image.png)',
        url,
        kind: 'feishu-docx',
        images: [{ path: imagePath, mimeType: 'image/png', alt: '架构图' }],
        details: { imageCount: 1 },
      }),
    } as unknown as LinkService;
    const tools = createLarkTools(
      makeDeps({
        dir,
        input: ['text', 'image'],
        downloadById: async () => ({ buffer: pngBytes(), contentType: 'image/png' }),
        links,
      }),
    );
    const tool = tools.find((item) => item.name === 'lark_read_url');
    assert.ok(tool);
    const result = await tool.execute('call_link_image', {
      url: 'https://acme.feishu.cn/docx/dox1',
    });
    assert.ok(result.content.some((block) => block.type === 'image'));
    assert.equal(result.details?.images instanceof Array, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('strict mode blocks reading an image_key that does not belong to the target message', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-tools-test-'));
  try {
    const tools = createLarkTools(
      makeDeps({
        dir,
        input: ['text'],
        allowCrossChat: false,
        downloadById: async () => ({ buffer: pngBytes(), contentType: 'image/png' }),
      }),
    );
    const tool = tools.find((item) => item.name === 'lark_read_image');
    assert.ok(tool);
    // message_id 缺省当前消息、image_key 是别处的：不能靠默认消息蒙混下载。
    await assert.rejects(
      tool.execute('call_foreign', { image_key: 'img_foreign123' }),
      /不属于这条消息/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('strict mode blocks sending unregistered media keys and unissued temp paths', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-tools-test-'));
  try {
    const knownMediaKeys = new Set(['img_known123']);
    const issuedMediaPaths = new Set<string>();
    const sent: Array<{ msgType: string; content: unknown }> = [];
    const tools = createLarkTools(
      makeDeps({
        dir,
        input: ['text'],
        allowCrossChat: false,
        knownMediaKeys,
        issuedMediaPaths,
        downloadById: async () => ({ buffer: pngBytes(), contentType: 'image/png' }),
        onSend: (message) => sent.push(message),
      }),
    );
    const tool = tools.find((item) => item.name === 'lark_send_message');
    assert.ok(tool);

    await assert.rejects(
      tool.execute('call_foreign_key', { image: 'img_foreign123', chat_id: 'oc_test' }),
      /未在本会话出现过/,
    );

    await tool.execute('call_known_key', { image: 'img_known123', chat_id: 'oc_test' });
    assert.equal(sent.at(-1)?.msgType, 'image');

    const foreignPath = path.join(dir, 'other.png');
    await writeFile(foreignPath, pngBytes());
    await assert.rejects(
      tool.execute('call_foreign_path', { image: foreignPath, chat_id: 'oc_test' }),
      /未在本会话签发/,
    );

    issuedMediaPaths.add(path.resolve(foreignPath));
    await tool.execute('call_issued_path', { image: foreignPath, chat_id: 'oc_test' });
    assert.equal(sent.at(-1)?.msgType, 'image');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('mentions render @all and never nest at tags', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-tools-test-'));
  try {
    const sent: Array<{ msgType: string; content: unknown }> = [];
    const tools = createLarkTools(
      makeDeps({
        dir,
        input: ['text'],
        downloadById: async () => ({ buffer: pngBytes(), contentType: 'image/png' }),
        onSend: (message) => sent.push(message),
      }),
    );
    const tool = tools.find((item) => item.name === 'lark_send_message');
    assert.ok(tool);

    await tool.execute('call_all', {
      text: 'Hi @all',
      mentions: [{ all: true }],
      chat_id: 'oc_test',
    });
    assert.deepEqual(sent.at(-1)?.content, {
      text: 'Hi <at user_id="all">所有人</at>',
    });

    await tool.execute('call_nested', {
      text: 'Hi @Alice @Bob done',
      mentions: [
        { name: 'Alice @Bob', open_id: 'ou_1' },
        { name: 'Bob', open_id: 'ou_2' },
      ],
      chat_id: 'oc_test',
    });
    assert.deepEqual(sent.at(-1)?.content, {
      text: 'Hi <at user_id="ou_1">Alice @Bob</at> done',
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('lark_send_message sends image-only and text + image messages', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-tools-test-'));
  try {
    const imagePath = path.join(dir, 'cat.png');
    await writeFile(imagePath, pngBytes());
    const sent: Array<{ msgType: string; content: unknown }> = [];
    const tools = createLarkTools(
      makeDeps({
        dir,
        input: ['text'],
        downloadById: async () => ({ buffer: pngBytes(), contentType: 'image/png' }),
        onSend: (message) => sent.push(message),
      }),
    );
    const tool = tools.find((item) => item.name === 'lark_send_message');
    assert.ok(tool);

    await tool.execute('call_image_only', { image: imagePath, chat_id: 'oc_test' });
    assert.equal(sent[0]?.msgType, 'image');
    assert.deepEqual(sent[0]?.content, { image_key: 'img_uploaded' });

    await tool.execute('call_image_caption', {
      text: '看这张图',
      image: imagePath,
      chat_id: 'oc_test',
    });
    assert.equal(sent[1]?.msgType, 'post');
    const content = sent[1]?.content as {
      zh_cn: { content: Array<Array<{ tag: string; text?: string; image_key?: string }>> };
    };
    const nodes = content.zh_cn.content.flat();
    assert.equal(nodes.find((node) => node.tag === 'text')?.text, '看这张图');
    assert.equal(nodes.find((node) => node.tag === 'img')?.image_key, 'img_uploaded');

    await assert.rejects(
      tool.execute('call_text_file', {
        text: '说明',
        file: imagePath,
        chat_id: 'oc_test',
      }),
      /text 只能和 image 一起发送/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('lark_add_reaction emoji examples follow done reaction config', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-tools-test-'));
  try {
    const deps = makeDeps({
      dir,
      input: ['text'],
      downloadById: async () => ({ buffer: pngBytes(), contentType: 'image/png' }),
    });
    deps.config.lark.doneReaction = '';
    const disabled = createLarkTools(deps).find((item) => item.name === 'lark_add_reaction');
    assert.ok(disabled);
    assert.doesNotMatch(disabled.description ?? '', /DONE/);
    assert.match(disabled.description ?? '', /THUMBSUP/);

    deps.config.lark.doneReaction = 'CHECK';
    const custom = createLarkTools(deps).find((item) => item.name === 'lark_add_reaction');
    assert.ok(custom);
    assert.match(custom.description ?? '', /CHECK/);
    assert.doesNotMatch(custom.description ?? '', /DONE/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
