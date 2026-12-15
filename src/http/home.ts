import type { WebAuthUser } from '../oauth/web.js';

export interface HomePagePaths {
  jsapi: string;
  login: string;
  logout: string;
  home: string;
}

export interface HomePageOptions {
  appId: string;
  jssdkUrl: string;
  authenticated: boolean;
  user?: WebAuthUser;
  /** 已经翻译成用户可读文案的错误。 */
  error?: string;
  /** 端内自动登录（有错误或已登录时关闭）。 */
  autoLogin: boolean;
  paths: HomePagePaths;
}

/**
 * 简易首页：
 * - 已登录：展示飞书身份和退出按钮；
 * - 未登录：端内自动走 JSAPI 免登，浏览器显示「使用飞书登录」按钮。
 *
 * 页面不引用任何外部资源；JSAPI 脚本仅在端内按需加载。
 */
export function renderHomePage(options: HomePageOptions): string {
  const user = options.user;
  const displayName = user?.name?.trim() || user?.openId || '';
  const avatar =
    user?.avatarUrl && /^https:\/\//i.test(user.avatarUrl) ? user.avatarUrl : undefined;
  const initial = Array.from(displayName)[0] ?? 'L';
  const config = {
    authenticated: options.authenticated,
    autoLogin: options.autoLogin,
    appId: options.appId,
    jssdkUrl: options.jssdkUrl,
    jsapiPath: options.paths.jsapi,
    logoutPath: options.paths.logout,
    homePath: options.paths.home,
  };

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>larkfaas</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #eef1f6;
    --bg-accent: #dfe8ff;
    --card: #ffffff;
    --fg: #1f2329;
    --muted: #646a73;
    --border: #e5e6eb;
    --soft: #f5f6f7;
    --brand: #3370ff;
    --brand-strong: #245bdb;
    --danger: #d83931;
    --danger-bg: #fff1f0;
    --shadow: 0 24px 64px rgba(31, 35, 41, 0.12);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #17181a;
      --bg-accent: #1d2536;
      --card: #232427;
      --fg: #f0f1f2;
      --muted: #a2a7ad;
      --border: #36383d;
      --soft: #2b2c30;
      --brand: #4c88ff;
      --brand-strong: #6a9bff;
      --danger: #ff7a72;
      --danger-bg: #3a2322;
      --shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
    }
  }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  html { height: 100%; }
  body {
    margin: 0;
    min-height: 100%;
    display: grid;
    place-items: center;
    padding: 24px;
    background:
      radial-gradient(1000px 500px at 50% -10%, var(--bg-accent), transparent 70%),
      var(--bg);
    color: var(--fg);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
      "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .card {
    width: 100%;
    max-width: 400px;
    padding: 36px 32px 32px;
    border: 1px solid var(--border);
    border-radius: 20px;
    background: var(--card);
    box-shadow: var(--shadow);
  }
  .logo {
    width: 52px;
    height: 52px;
    display: grid;
    place-items: center;
    border-radius: 15px;
    background: linear-gradient(135deg, var(--brand), #7aa2ff);
    color: #fff;
    font-size: 24px;
    font-weight: 700;
    letter-spacing: -0.02em;
    box-shadow: 0 10px 24px rgba(51, 112, 255, 0.32);
  }
  h1 { margin: 20px 0 4px; font-size: 22px; line-height: 1.3; }
  .sub { margin: 0; color: var(--muted); font-size: 14px; line-height: 1.6; }
  .notice {
    margin-top: 20px;
    padding: 11px 14px;
    border: 1px solid rgba(216, 57, 49, 0.35);
    border-radius: 10px;
    background: var(--danger-bg);
    color: var(--danger);
    font-size: 13px;
    line-height: 1.55;
  }
  .user {
    display: flex;
    align-items: center;
    gap: 14px;
    margin: 28px 0 20px;
    padding: 16px;
    border: 1px solid var(--border);
    border-radius: 14px;
    background: var(--soft);
  }
  .avatar, .avatar-fallback {
    width: 52px;
    height: 52px;
    flex: none;
    border-radius: 50%;
    object-fit: cover;
  }
  .avatar-fallback {
    display: grid;
    place-items: center;
    background: linear-gradient(135deg, var(--brand), #7aa2ff);
    color: #fff;
    font-size: 21px;
    font-weight: 600;
  }
  .name { font-size: 16px; font-weight: 600; line-height: 1.4; word-break: break-word; }
  .openid {
    margin-top: 3px;
    color: var(--muted);
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
    line-height: 1.5;
    word-break: break-all;
  }
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: 44px;
    padding: 0 18px;
    border: 1px solid transparent;
    border-radius: 10px;
    background: var(--brand);
    color: #fff;
    font: inherit;
    font-size: 15px;
    font-weight: 600;
    text-decoration: none;
    cursor: pointer;
    transition: background 0.15s ease, transform 0.15s ease;
  }
  .btn:hover { background: var(--brand-strong); }
  .btn:active { transform: translateY(1px); }
  .btn.secondary {
    background: transparent;
    color: var(--fg);
    border-color: var(--border);
  }
  .btn.secondary:hover { background: var(--soft); }
  .status {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-top: 28px;
    color: var(--muted);
    font-size: 14px;
    line-height: 1.5;
  }
  .spinner {
    width: 17px;
    height: 17px;
    flex: none;
    border: 2px solid rgba(51, 112, 255, 0.25);
    border-top-color: var(--brand);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }
  .actions { margin-top: 28px; }
  .hint {
    margin: 14px 0 0;
    color: var(--muted);
    font-size: 12px;
    line-height: 1.6;
    text-align: center;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
</style>
</head>
<body>
<main class="card">
  <div class="logo" aria-hidden="true">L</div>
  <h1>larkfaas</h1>
  <p class="sub">飞书机器人模板</p>
  ${
    options.error
      ? `<div class="notice" role="alert">${escapeHtml(options.error)}</div>`
      : ''
  }
  ${
    options.authenticated && user
      ? `<div class="user">
    ${
      avatar
        ? `<img class="avatar" src="${escapeHtml(avatar)}" alt="" referrerpolicy="no-referrer">`
        : `<div class="avatar-fallback" aria-hidden="true">${escapeHtml(initial)}</div>`
    }
    <div>
      <div class="name">${escapeHtml(displayName || '已登录')}</div>
      <div class="openid">${escapeHtml(user.openId)}</div>
    </div>
  </div>
  <button id="logout-btn" class="btn secondary" type="button">退出登录</button>`
      : `<div id="auto-status" class="status" role="status" aria-live="polite" hidden>
    <span class="spinner" aria-hidden="true"></span>
    <span>正在通过飞书自动登录…</span>
  </div>
  <div id="login-actions" class="actions">
    <a class="btn" href="${escapeHtml(options.paths.login)}">使用飞书登录</a>
    <p class="hint">在飞书客户端内打开会自动完成登录；浏览器中请使用上方按钮。</p>
  </div>`
  }
</main>
<script id="home-config" type="application/json">${jsonForHtml(config)}</script>
<script>
(function () {
  var cfgEl = document.getElementById('home-config');
  if (!cfgEl) return;
  var cfg;
  try { cfg = JSON.parse(cfgEl.textContent || '{}'); } catch (e) { return; }

  var logoutBtn = document.getElementById('logout-btn');
  if (logoutBtn) {
    logoutBtn.addEventListener('click', function () {
      logoutBtn.disabled = true;
      logoutBtn.textContent = '正在退出…';
      fetch(cfg.logoutPath || '/api/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' }
      }).catch(function () {}).then(function () {
        location.replace(cfg.homePath || '/');
      });
    });
    return;
  }

  if (cfg.authenticated || !cfg.autoLogin) return;

  var statusEl = document.getElementById('auto-status');
  var actionsEl = document.getElementById('login-actions');
  var statusText = statusEl ? statusEl.querySelector('span:last-child') : null;

  function showError(message) {
    if (statusEl) statusEl.hidden = true;
    if (actionsEl) actionsEl.hidden = false;
    var notice = document.createElement('div');
    notice.className = 'notice';
    notice.setAttribute('role', 'alert');
    notice.textContent = message;
    // 飞书要求当前页面 URL（去掉 ? / #）出现在应用的重定向 URL 列表中。
    // 把实际地址显示出来，方便直接复制到开发者后台核对。
    var detail = document.createElement('div');
    detail.style.marginTop = '6px';
    detail.style.opacity = '0.8';
    detail.style.wordBreak = 'break-all';
    detail.textContent =
      '当前页面：' + location.href.split('?')[0].split('#')[0];
    notice.appendChild(detail);
    var card = document.querySelector('.card');
    if (card) card.insertBefore(notice, card.querySelector('.actions') || null);
  }

  function inFeishu() {
    return /lark|feishu/i.test(navigator.userAgent || '');
  }

  if (!inFeishu()) return;
  if (statusEl) statusEl.hidden = false;
  if (actionsEl) actionsEl.hidden = true;

  var finished = false;
  var timer = window.setTimeout(function () {
    finish('自动登录超时，请使用下方按钮登录。');
  }, 60000);

  function finish(message) {
    if (finished) return;
    finished = true;
    window.clearTimeout(timer);
    if (message) showError(message);
  }

  function authErrorText(err) {
    var code = err && (err.errno || err.errCode);
    if (code === 103) return '飞书客户端版本过低，请升级后重试。';
    if (code === 10200) return '应用 App ID 无效。';
    if (code === 10228) return '当前用户不在应用可用范围内。';
    if (code === 10235) {
      return '应用未配置网页应用重定向 URL（errno 10235），请联系管理员。';
    }
    if (code === 10236) {
      return '当前页面地址不在应用的重定向 URL 列表中（errno 10236），请联系管理员。';
    }
    if (code === 2700002) return '你取消了飞书授权。';
    if (err && typeof err.message === 'string' && err.message) return err.message;
    return '飞书自动登录失败，请使用下方按钮登录。';
  }

  function randomState() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') {
        return window.crypto.randomUUID();
      }
      if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
        var bytes = new Uint8Array(16);
        window.crypto.getRandomValues(bytes);
        return Array.prototype.map.call(bytes, function (b) {
          return ('0' + b.toString(16)).slice(-2);
        }).join('');
      }
    } catch (e) {}
    return String(Date.now()) + Math.random().toString(36).slice(2);
  }

  function requestAuthCode(tt) {
    return new Promise(function (resolve, reject) {
      if (typeof tt.requestAuthCode !== 'function') {
        reject(new Error('当前飞书版本不支持网页应用免登，请升级飞书客户端。'));
        return;
      }
      tt.requestAuthCode({
        appId: cfg.appId,
        success: function (res) { resolve(res && res.code); },
        fail: function (err) { reject(err || new Error('免登失败')); }
      });
    });
  }

  function getCode() {
    return new Promise(function (resolve, reject) {
      var tt = window.tt;
      if (!tt) {
        reject(new Error('飞书 JSSDK 未就绪，请重新打开页面。'));
        return;
      }
      if (typeof tt.requestAccess !== 'function') {
        requestAuthCode(tt).then(resolve, reject);
        return;
      }
      var settled = false;
      tt.requestAccess({
        appID: cfg.appId,
        // 空数组 = 只申请获取登录用户信息的权限，不额外索取业务权限。
        scopeList: [],
        state: randomState(),
        success: function (res) {
          if (settled) return;
          settled = true;
          resolve(res && res.code);
        },
        fail: function (err) {
          if (settled) return;
          settled = true;
          var code = err && (err.errno || err.errCode);
          if (code === 103) {
            requestAuthCode(tt).then(resolve, reject);
            return;
          }
          reject(err || new Error('授权失败'));
        }
      });
    });
  }

  function postCode(code) {
    return fetch(cfg.jsapiPath, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: code })
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok || !body || body.ok !== true) {
          var message = body && typeof body.message === 'string' ? body.message : '';
          throw new Error(message || '登录失败，请重试。');
        }
        return body.user;
      });
    });
  }

  function loadSdk(callback) {
    if (window.h5sdk) {
      callback();
      return;
    }
    var script = document.createElement('script');
    script.src = cfg.jssdkUrl;
    script.onload = callback;
    script.onerror = function () { finish('飞书 JSSDK 加载失败，请检查网络后重试。'); };
    document.head.appendChild(script);
  }

  loadSdk(function () {
    if (finished) return;
    if (!window.h5sdk || typeof window.h5sdk.ready !== 'function') {
      finish('当前环境不支持飞书免登，请使用下方按钮登录。');
      return;
    }
    var authStarted = false;
    window.h5sdk.ready(function () {
      if (finished || authStarted) return;
      authStarted = true;
      if (statusText) statusText.textContent = '正在确认飞书身份…';
      getCode().then(function (code) {
        if (finished) return;
        if (!code) throw new Error('没有拿到飞书授权码，请重试。');
        return postCode(code);
      }).then(function () {
        if (finished) return;
        finished = true;
        window.clearTimeout(timer);
        location.replace(cfg.homePath || '/');
      }).catch(function (err) {
        if (window.console && typeof console.error === 'function') {
          console.error('[larkfaas] feishu web login failed', err);
        }
        finish(authErrorText(err));
      });
    });
  });
})();
</script>
</body>
</html>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function jsonForHtml(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}
