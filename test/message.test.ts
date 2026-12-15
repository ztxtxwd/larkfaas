import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyFilePreviews,
  collectFileRefs,
  formatHistory,
  formatMessageLine,
  hydrateMentions,
  normalizeMessage,
  parseMessageContent,
  summarizeCard,
} from '../src/lark/message.js';
import {
  LarkMessages,
  buildMarkdownCard,
  splitMarkdownForCards,
  type PostContent,
} from '../src/lark/format.js';

test('normalizes event message shape and mentions', () => {
  const message = normalizeMessage({
    message_id: 'om_1',
    chat_id: 'oc_1',
    chat_type: 'group',
    message_type: 'text',
    content: JSON.stringify({ text: '@_user_1 你好' }),
    create_time: '1700000000000',
    sender: { sender_id: { open_id: 'ou_user' }, sender_type: 'user' },
    mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: '机器人' }],
  });
  assert.ok(message);
  assert.equal(message.messageId, 'om_1');
  assert.equal(message.msgType, 'text');
  assert.equal(message.sender.id, 'ou_user');
  assert.equal(message.mentions[0]?.openId, 'ou_bot');
  assert.equal(message.createTime, 1_700_000_000_000);
});

test('hydrates and strips bot mention', () => {
  assert.equal(
    hydrateMentions('@_user_1 你好 @_user_2', [
      { key: '@_user_1', name: '机器人', openId: 'ou_bot' },
      { key: '@_user_2', name: '张三', openId: 'ou_u' },
    ], { botOpenId: 'ou_bot' }),
    '你好 @张三',
  );
});

test('keeps structured mentions and strips bot mention from text', () => {
  const parsed = parse(
    'text',
    { text: '@_user_1 请 @_user_2 看下' },
    [
      { key: '@_user_1', id: { open_id: 'ou_bot' }, name: '机器人' },
      { key: '@_user_2', id: { open_id: 'ou_zhang' }, name: '张三' },
    ],
    { botOpenId: 'ou_bot', botName: '机器人' },
  );
  assert.equal(parsed.text, '请 @张三 看下');
  assert.equal(parsed.mentions.length, 2);
  assert.deepEqual(
    parsed.mentions.map((mention) => ({
      name: mention.name,
      openId: mention.openId,
      bot: mention.bot ?? false,
    })),
    [
      { name: '机器人', openId: 'ou_bot', bot: true },
      { name: '张三', openId: 'ou_zhang', bot: false },
    ],
  );
});

test('strips bot mention from post at nodes', () => {
  const parsed = parse(
    'post',
    {
      content: [
        [
          { tag: 'at', user_id: '@_user_1', user_name: '' },
          { tag: 'text', text: ' 你好' },
        ],
      ],
    },
    [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: '机器人' }],
    { botOpenId: 'ou_bot', botName: '机器人' },
  );
  assert.equal(parsed.text, '你好');
  assert.equal(parsed.mentions[0]?.bot, true);
  assert.equal(parsed.mentions[0]?.openId, 'ou_bot');
});

test('parses <at> tags from content_v2 text and mention all', () => {
  const parsed = parse('text', {
    text: '<at user_id="ou_zhang">张三</at> 请看 <at user_id="all">所有人</at>',
  });
  assert.equal(parsed.text, '@张三 请看 @所有人');
  assert.deepEqual(
    parsed.mentions.map((mention) => ({
      name: mention.name,
      openId: mention.openId,
      all: mention.all ?? false,
    })),
    [
      { name: '张三', openId: 'ou_zhang', all: false },
      { name: '所有人', openId: undefined, all: true },
    ],
  );
});

test('unresolved mention placeholders degrade to a readable label', () => {
  const parsed = parse('text', { text: '@_user_9 你好' });
  assert.equal(parsed.text, '@用户 你好');
});

test('@所有人 works even when mentions is empty', () => {
  const parsed = parse('text', { text: '@_all 请注意' });
  assert.equal(parsed.text, '@所有人 请注意');
  assert.deepEqual(parsed.mentions, [{ name: '所有人', all: true }]);
});

test('post at node with @_all placeholder is recognized as mention all', () => {
  const parsed = parse('post', {
    content: [[{ tag: 'at', user_id: '@_all' }, { tag: 'text', text: ' 请注意' }]],
  });
  assert.equal(parsed.text, '@所有人 请注意');
  assert.equal(parsed.mentions[0]?.all, true);
});

test('parses post rich text with image and link', () => {
  const content = JSON.stringify({
    zh_cn: {
      title: '标题',
      content: [
        [
          { tag: 'text', text: 'hello ' },
          { tag: 'img', image_key: 'img_1' },
        ],
        [{ tag: 'a', text: '链接', href: 'https://example.com' }],
      ],
    },
  });
  const message = normalizeMessage({
    message_id: 'om_post',
    chat_id: 'oc_1',
    msg_type: 'post',
    content,
    create_time: '1700000000000',
    sender: { id: 'ou_user', id_type: 'open_id', sender_type: 'user' },
    mentions: [],
  });
  assert.ok(message);
  const parsed = parseMessageContent(message);
  assert.match(parsed.text, /标题/);
  assert.match(parsed.text, /image_key=img_1/);
  assert.match(parsed.text, /https:\/\/example.com/);
  assert.equal(parsed.images[0]?.imageKey, 'img_1');
});

test('parses the flat post shape that receive events actually deliver', () => {
  // im.message.receive_v1 的 post 没有 zh_cn 外壳，直接是 { title, content }。
  const parsed = parse(
    'post',
    {
      title: '周报',
      content: [
        [
          { tag: 'text', text: '本周完成：' },
          { tag: 'a', text: '文档', href: 'https://example.com/doc' },
          { tag: 'at', user_id: '@_user_1', user_name: '' },
        ],
        [{ tag: 'img', image_key: 'img_flat' }],
      ],
    },
    [{ key: '@_user_1', id: { open_id: 'ou_zhang' }, name: '张三' }],
  );
  assert.match(parsed.text, /周报/);
  assert.match(parsed.text, /本周完成/);
  assert.match(parsed.text, /文档 \(https:\/\/example\.com\/doc\)/);
  assert.match(parsed.text, /@张三/);
  assert.match(parsed.text, /image_key=img_flat/);
  assert.ok(!parsed.text.includes('[富文本]'));
  assert.equal(parsed.images[0]?.imageKey, 'img_flat');
});

test('parses post locale wrapper used by the send API', () => {
  const parsed = parse('post', {
    zh_cn: {
      title: '标题',
      content: [[{ tag: 'text', text: '正文' }]],
    },
  });
  assert.match(parsed.text, /标题/);
  assert.match(parsed.text, /正文/);
});

test('summarizes interactive card without raw json', () => {
  const card = JSON.stringify({
    schema: '2.0',
    config: { summary: { content: '摘要文字' } },
    header: { title: { content: '卡片标题' } },
    body: { elements: [{ tag: 'markdown', content: '正文内容' }] },
  });
  const summary = summarizeCard(card);
  assert.match(summary, /摘要文字/);
  assert.match(summary, /卡片标题/);
  assert.match(summary, /正文内容/);
  assert.ok(!summary.includes('"schema"'));
});

test('merge_forward keeps only a reference id', () => {
  const message = normalizeMessage({
    message_id: 'om_mf',
    chat_id: 'oc_1',
    msg_type: 'merge_forward',
    content: JSON.stringify({ message_id: 'om_mf' }),
    create_time: '1700000000000',
    sender: { id: 'ou_user', id_type: 'open_id', sender_type: 'user' },
    mentions: [],
  });
  assert.ok(message);
  const parsed = parseMessageContent(message);
  assert.equal(parsed.mergeForwardId, 'om_mf');
  assert.match(parsed.text, /合并转发/);
});

test('formatHistory can hide ids and attachment keys', () => {
  const messages = [
    normalizeMessage({
      message_id: 'om_a',
      chat_id: 'oc_1',
      msg_type: 'text',
      content: JSON.stringify({ text: '你好' }),
      create_time: '1700000000000',
      sender: { id: 'ou_user', id_type: 'open_id', sender_type: 'user' },
      mentions: [],
    })!,
    normalizeMessage({
      message_id: 'om_b',
      chat_id: 'oc_1',
      msg_type: 'image',
      content: JSON.stringify({ image_key: 'img_secret_key' }),
      create_time: '1700000001000',
      sender: { id: 'ou_user', id_type: 'open_id', sender_type: 'user' },
      mentions: [],
    })!,
  ];
  const text = formatHistory(messages, {
    names: new Map([['ou_user', '张三']]),
    includeIds: false,
    includeKeys: false,
    timeZone: 'Asia/Shanghai',
  });
  assert.match(text, /张三/);
  assert.match(text, /你好/);
  assert.ok(!text.includes('mid='));
  assert.ok(!text.includes('img_secret_key'));
});

test('markdown card has summary and splits long content', () => {
  const card = buildMarkdownCard('**你好**', { title: '标题' });
  assert.equal(card.schema, '2.0');
  const config = card.config as { summary: { content: string } };
  assert.ok(config.summary.content.length > 0);
  const chunks = splitMarkdownForCards('a'.repeat(50), 20);
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(''), 'a'.repeat(50));
});

function parse(
  type: string,
  content: unknown,
  mentions: unknown[] = [],
  options: { botOpenId?: string; botName?: string } = {},
) {
  const message = normalizeMessage({
    message_id: `om_${type}`,
    chat_id: 'oc_1',
    msg_type: type,
    content: JSON.stringify(content),
    create_time: '1700000000000',
    sender: { id: 'ou_user', id_type: 'open_id', sender_type: 'user' },
    mentions,
  });
  assert.ok(message);
  return parseMessageContent(message, options);
}

// 第一个示例的核心要求：各种飞书消息类型都要能被理解成模型可用的紧凑内容。
const inboundCases: Array<{
  label: string;
  type: string;
  content: unknown;
  text: RegExp | string;
  check?: (parsed: ReturnType<typeof parse>) => void;
}> = [
  {
    label: 'image',
    type: 'image',
    content: { image_key: 'img_1' },
    text: /\[图片 image_key=img_1\]/,
    check: (parsed) => {
      assert.equal(parsed.images.length, 1);
      assert.equal(parsed.images[0]?.imageKey, 'img_1');
      assert.equal(parsed.images[0]?.messageId, 'om_image');
    },
  },
  {
    label: 'file',
    type: 'file',
    content: { file_key: 'file_1', file_name: '报告.pdf' },
    text: /\[文件 报告\.pdf file_key=file_1\]/,
    check: (parsed) => {
      assert.deepEqual(parsed.attachments[0], {
        type: 'file',
        fileKey: 'file_1',
        fileName: '报告.pdf',
      });
      assert.deepEqual(parsed.files[0], {
        messageId: 'om_file',
        fileKey: 'file_1',
        fileName: '报告.pdf',
      });
    },
  },
  {
    label: 'audio',
    type: 'audio',
    content: { file_key: 'audio_1', duration: 3200 },
    text: /\[语音 3s file_key=audio_1\]/,
    check: (parsed) => {
      assert.equal(parsed.attachments[0]?.type, 'audio');
      assert.equal(parsed.attachments[0]?.durationMs, 3200);
    },
  },
  {
    label: 'media',
    type: 'media',
    content: {
      file_key: 'video_1',
      file_name: 'demo.mp4',
      image_key: 'cover_1',
      duration: 5000,
    },
    text: '[视频 demo.mp4 5s file_key=video_1] [图片 image_key=cover_1]',
    check: (parsed) => {
      assert.equal(parsed.attachments[0]?.type, 'media');
      assert.equal(parsed.attachments[0]?.fileName, 'demo.mp4');
      assert.equal(parsed.attachments[0]?.coverImageKey, 'cover_1');
      assert.equal(parsed.attachments[0]?.durationMs, 5000);
      // 视频封面也作为图片引用，当前消息会附缩略图。
      assert.deepEqual(parsed.images[0], { messageId: 'om_media', imageKey: 'cover_1' });
    },
  },
  {
    label: 'sticker',
    type: 'sticker',
    content: { file_key: 'sticker_1' },
    text: '[表情 file_key=sticker_1]',
    check: (parsed) => {
      assert.equal(parsed.attachments[0]?.type, 'sticker');
      assert.equal(parsed.attachments[0]?.fileKey, 'sticker_1');
    },
  },
  {
    label: 'share_chat',
    type: 'share_chat',
    content: { chat_id: 'oc_shared' },
    text: '[群名片 chat_id=oc_shared]',
  },
  {
    label: 'share_user',
    type: 'share_user',
    content: { user_id: 'ou_shared' },
    text: '[个人名片 open_id=ou_shared]',
  },
  {
    label: 'system',
    type: 'system',
    content: { params: { divider_text: { text: '群公告已更新' } } },
    text: '[系统消息 群公告已更新]',
  },
  {
    label: 'location',
    type: 'location',
    content: { name: '天安门', address: '北京市东城区' },
    text: '[位置 天安门 北京市东城区]',
  },
  {
    label: 'video_chat',
    type: 'video_chat',
    content: { topic: '周会' },
    text: '[视频会议 周会]',
  },
  {
    label: 'hongbao',
    type: 'hongbao',
    content: { text: '恭喜发财' },
    text: '[hongbao 恭喜发财]',
  },
  {
    label: 'unknown type',
    type: 'some_new_type',
    content: { text: '新消息' },
    text: '[some_new_type 新消息]',
  },
];

for (const testCase of inboundCases) {
  test(`parses ${testCase.label} message`, () => {
    const parsed = parse(testCase.type, testCase.content);
    if (typeof testCase.text === 'string') {
      assert.equal(parsed.text, testCase.text);
    } else {
      assert.match(parsed.text, testCase.text);
    }
    testCase.check?.(parsed);
  });
}

test('parses post media node into attachment', () => {
  const parsed = parse('post', {
    zh_cn: {
      content: [[{ tag: 'media', file_key: 'video_2' }]],
    },
  });
  assert.match(parsed.text, /\[视频 file_key=video_2\]/);
  assert.deepEqual(parsed.attachments[0], { type: 'media', fileKey: 'video_2' });
});

test('parses post file node into a file ref', () => {
  const parsed = parse('post', {
    zh_cn: {
      content: [
        [
          { tag: 'text', text: '附件：' },
          { tag: 'file', file_key: 'file_post', file_name: '说明.md' },
        ],
      ],
    },
  });
  assert.match(parsed.text, /附件：\[文件 说明\.md file_key=file_post\]/);
  assert.deepEqual(parsed.files[0], {
    messageId: 'om_post',
    fileKey: 'file_post',
    fileName: '说明.md',
  });
  assert.deepEqual(parsed.attachments[0], {
    type: 'file',
    fileKey: 'file_post',
    fileName: '说明.md',
  });
});

test('prefers post content_v2 and keeps markdown and embedded images', () => {
  const parsed = parse('post', {
    title: '日报',
    content: [[{ tag: 'text', text: '旧版正文' }]],
    content_v2: [[{ tag: 'md', text: '# 标题\n\n- 列表项\n\n![截图](img_v2_1)' }]],
  });
  assert.match(parsed.text, /# 标题/);
  assert.match(parsed.text, /- 列表项/);
  assert.ok(!parsed.text.includes('旧版正文'));
  assert.deepEqual(parsed.images, [{ messageId: 'om_post', imageKey: 'img_v2_1' }]);
});

test('post renders styles, links, code blocks, emotions and dividers', () => {
  const parsed = parse('post', {
    content: [
      [
        { tag: 'text', text: '重点', style: ['bold'] },
        { tag: 'text', text: '斜体', style: ['italic'] },
        { tag: 'a', text: '文档', href: 'https://example.com' },
      ],
      [{ tag: 'code_block', language: 'PYTHON', text: 'print("hi")' }],
      [{ tag: 'emotion', emoji_type: 'SMILE' }],
      [{ tag: 'hr' }],
    ],
  });
  assert.match(parsed.text, /\*\*重点\*\*/);
  assert.match(parsed.text, /\*斜体\*/);
  assert.match(parsed.text, /文档 \(https:\/\/example\.com\)/);
  assert.match(parsed.text, /```python\nprint\("hi"\)\n```/);
  assert.match(parsed.text, /\[表情 SMILE\]/);
  assert.match(parsed.text, /---/);
});

test('post media node keeps file key, duration and cover image', () => {
  const parsed = parse('post', {
    content: [
      [
        {
          tag: 'media',
          file_key: 'video_9',
          image_key: 'cover_9',
          file_name: 'clip.mp4',
          duration: 2000,
        },
      ],
    ],
  });
  assert.equal(
    parsed.text,
    '[视频 clip.mp4 2s file_key=video_9] [图片 image_key=cover_9]',
  );
  assert.deepEqual(parsed.images, [{ messageId: 'om_post', imageKey: 'cover_9' }]);
  assert.equal(parsed.attachments[0]?.durationMs, 2000);
  assert.equal(parsed.attachments[0]?.coverImageKey, 'cover_9');
});

test('summarizes the transformed card shape delivered by receive events', () => {
  const parsed = parse('interactive', {
    title: '审批通知',
    elements: [
      [{ tag: 'markdown', content: '张三提交了报销申请' }],
      [{ tag: 'button', text: '去审批', type: 'primary' }],
    ],
  });
  assert.match(parsed.text, /审批通知/);
  assert.match(parsed.text, /张三提交了报销申请/);
  assert.match(parsed.text, /去审批/);
  assert.ok(!parsed.text.includes('"elements"'));
});

test('parses folder, todo, calendar and system template messages', () => {
  const folder = parse('folder', {
    file_key: 'file_folder',
    file_name: '项目资料',
  });
  assert.equal(
    folder.text,
    '[文件夹 项目资料 file_key=file_folder（飞书接口不支持下载文件夹）]',
  );

  const todo = parse('todo', {
    task_id: 'task_1',
    summary: {
      title: '提交周报',
      content: [[{ tag: 'text', text: '周五前完成' }]],
    },
    due_time: '1735689600000',
  });
  assert.match(todo.text, /\[任务/);
  assert.match(todo.text, /提交周报/);
  assert.match(todo.text, /周五前完成/);
  assert.match(todo.text, /截止 1735689600000/);

  const calendar = parse('calendar', {
    summary: '周会',
    start_time: '2026-01-02 10:00',
    end_time: '2026-01-02 11:00',
  });
  assert.equal(calendar.text, '[日程 周会 2026-01-02 10:00~2026-01-02 11:00]');

  const shareCalendar = parse('share_calendar', { summary: '项目日历' });
  assert.equal(shareCalendar.text, '[日程共享 项目日历]');

  const system = parse('system', {
    template: '{from_user} 邀请 {to_chatters} 加入群聊',
    from_user: ['张三'],
    to_chatters: ['李四', '王五'],
  });
  assert.equal(system.text, '[系统消息 张三 邀请 李四、王五 加入群聊]');
});

test('file placeholders get a local path and truncated preview', () => {
  const text = '附件 [文件 说明.md file_key=file_1]';
  const out = applyFilePreviews(
    text,
    [{ messageId: 'om', fileKey: 'file_1', fileName: '说明.md' }],
    new Map([
      [
        'file_1',
        {
          path: '/tmp/larkfaas-files/notes-abc.txt',
          preview: '第一行\n第二行',
          truncated: true,
        },
      ],
    ]),
  );
  assert.equal(
    out,
    '附件 [文件 说明.md file_key=file_1 path=/tmp/larkfaas-files/notes-abc.txt 预览: 第一行 第二行…]',
  );

  const withoutPaths = applyFilePreviews(
    text,
    [{ messageId: 'om', fileKey: 'file_1', fileName: '说明.md' }],
    new Map([['file_1', { path: '/tmp/x', preview: '内容' }]]),
    { includePaths: false },
  );
  assert.equal(withoutPaths, '附件 [文件 说明.md file_key=file_1 预览: 内容]');
});

test('formatMessageLine renders file previews and can hide keys', () => {
  const message = normalizeMessage({
    message_id: 'om_file',
    chat_id: 'oc_1',
    msg_type: 'file',
    content: JSON.stringify({ file_key: 'file_1', file_name: '报告.txt' }),
    create_time: '1700000000000',
    sender: { id: 'ou_user', id_type: 'open_id', sender_type: 'user' },
    mentions: [],
  });
  assert.ok(message);
  const filePreviews = new Map([
    ['file_1', { path: '/tmp/larkfaas-files/report.txt', preview: '前一百个字符', truncated: true }],
  ]);
  const line = formatMessageLine(message, {
    includeKeys: false,
    includePaths: true,
    filePreviews,
  });
  assert.match(line, /\[文件 报告\.txt path=\/tmp\/larkfaas-files\/report\.txt 预览: 前一百个字符…\]/);
  assert.ok(!line.includes('file_key='));

  assert.deepEqual(
    collectFileRefs([message]).map((file) => file.fileKey),
    ['file_1'],
  );
});

test('unknown content shape still produces a placeholder', () => {
  const parsed = parse('text', {});
  assert.equal(parsed.text, '[text]');
});

test('history lines include mention open_ids when ids are requested', () => {
  const message = normalizeMessage({
    message_id: 'om_mention',
    chat_id: 'oc_1',
    msg_type: 'text',
    content: JSON.stringify({ text: '@_user_1 你看下' }),
    create_time: '1700000000000',
    sender: { id: 'ou_user', id_type: 'open_id', sender_type: 'user' },
    mentions: [{ key: '@_user_1', id: { open_id: 'ou_zhang' }, name: '张三' }],
  });
  assert.ok(message);
  const line = formatMessageLine(message, { includeIds: true });
  assert.match(line, /@张三/);
  assert.match(line, /mentions: 张三=ou_zhang/);
});

test('outbound text messages render mention tags', () => {
  const message = LarkMessages.text('请 @张三 和 @所有人 看一下', {
    mentions: [
      { name: '张三', openId: 'ou_zhang' },
      { all: true },
    ],
  });
  assert.deepEqual(message.content, {
    text: '请 <at user_id="ou_zhang">张三</at> 和 <at user_id="all">所有人</at> 看一下',
  });
});

test('outbound post messages render at nodes', () => {
  const message = LarkMessages.post({
    paragraphs: '请 @张三 看下\n\n@所有人 注意',
    mentions: [{ name: '张三', openId: 'ou_zhang' }, { all: true }],
  });
  const content = message.content as PostContent;
  assert.deepEqual(content.zh_cn.content, [
    [
      { tag: 'text', text: '请 ' },
      { tag: 'at', user_id: 'ou_zhang', user_name: '张三' },
      { tag: 'text', text: ' 看下' },
    ],
    [
      { tag: 'at', user_id: 'all', user_name: '所有人' },
      { tag: 'text', text: ' 注意' },
    ],
  ]);
});

test('outbound post md nodes render mention tags', () => {
  const message = LarkMessages.post({
    paragraphs: [[{ tag: 'md', text: '请 @张三 看' }]],
    mentions: [{ name: '张三', openId: 'ou_zhang' }],
  });
  const content = message.content as PostContent;
  assert.equal(
    content.zh_cn.content[0]?.[0]?.text,
    '请 <at user_id="ou_zhang">张三</at> 看',
  );
});

test('markdown cards convert mentions to card syntax', () => {
  const card = buildMarkdownCard('请 @张三 看 <at user_id="ou_li">李四</at>', {
    mentions: [{ name: '张三', openId: 'ou_zhang' }],
  });
  const body = card.body as { elements: Array<{ tag: string; content: string }> };
  assert.equal(body.elements[0]?.content, '请 <at id=ou_zhang></at> 看 <at id=ou_li></at>');
});

test('outbound system divider uses the feishu system message shape', () => {
  const message = LarkMessages.systemDivider('以下是新话题');
  assert.equal(message.msgType, 'system');
  assert.deepEqual(message.content, {
    type: 'divider',
    params: { divider_text: { text: '以下是新话题' } },
    options: { need_rollup: true },
  });
  assert.equal(LarkMessages.systemDivider().content !== undefined, true);
});
