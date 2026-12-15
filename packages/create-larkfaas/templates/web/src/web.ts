import type { ConfigureWeb } from 'larkfaas';

/**
 * 注册自己的网页应用页面和 API。
 *
 * - app 是 Hono 实例，可以直接 app.get/post/put/delete...
 * - readSession(c) 返回当前登录用户；未登录返回 undefined。
 * - 业务权限请按 session.user.openId 自行校验。
 */
export const configureWeb: ConfigureWeb = (app, { readSession }) => {
  app.get('/api/hello', (c) => {
    const session = readSession(c);
    if (!session) {
      return c.json({ ok: false, message: '请先登录' }, 401);
    }
    return c.json({
      ok: true,
      message: `你好，${session.user.name ?? session.user.openId}`,
      openId: session.user.openId,
    });
  });

  app.get('/app', (c) => {
    const session = readSession(c);
    if (!session) return c.redirect('/');
    const name = escapeHtml(session.user.name ?? session.user.openId);
    return c.html(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{{name}}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; margin: 0; padding: 48px 24px; color: #1f2329; }
    main { max-width: 640px; margin: 0 auto; }
    code { background: #f5f6f7; padding: 2px 6px; border-radius: 4px; }
  </style>
</head>
<body>
  <main>
    <h1>你好，${name}</h1>
    <p>这是 {{name}} 的网页应用示例页面。</p>
    <p>登录用户 open_id：<code>${escapeHtml(session.user.openId)}</code></p>
    <p><a href="/api/hello">调用 /api/hello</a> · <a href="/">返回首页</a></p>
  </main>
</body>
</html>`);
  });
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
