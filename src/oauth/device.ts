/**
 * 飞书 OAuth 2.0 设备授权（RFC 8628）与 token 刷新。
 *
 * 用设备授权的好处是不需要公网 redirect_uri，机器人可以在本地/内网运行；
 * 授权页通过 AppLink 在飞书侧边栏打开，用户在端内完成确认。
 */

export interface OAuthApp {
  appId: string;
  appSecret: string;
  /** OpenAPI 域名，例如 https://open.feishu.cn。用于 token / user_info。 */
  domain: string;
  /** 账号域名，例如 https://accounts.feishu.cn。用于 device_authorization。 */
  accountsDomain: string;
}

export interface DeviceAuthorization {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresIn: number;
  interval: number;
}

export interface OAuthTokenSet {
  accessToken: string;
  refreshToken: string;
  /** access token 有效期（秒）。 */
  expiresIn: number;
  /** refresh token 有效期（秒）。 */
  refreshTokenExpiresIn: number;
  scope?: string;
  tokenType?: string;
}

export type DevicePollResult =
  | { status: 'ok'; token: OAuthTokenSet }
  | { status: 'pending' }
  | { status: 'slow_down' }
  | { status: 'expired' }
  | { status: 'denied' };

export interface OAuthUserInfo {
  openId: string;
  name?: string;
  avatarUrl?: string;
}

export class OAuthError extends Error {
  constructor(
    message: string,
    readonly opts: { code?: string; description?: string; status?: number } = {},
  ) {
    super(message);
    this.name = 'OAuthError';
  }
}

type FetchImpl = typeof fetch;

export async function requestDeviceAuthorization(
  app: OAuthApp,
  scopes: string[],
  fetchImpl: FetchImpl = fetch,
): Promise<DeviceAuthorization> {
  const response = await fetchImpl(`${app.accountsDomain}/oauth/v1/device_authorization`, {
    method: 'POST',
    headers: oauthHeaders(app),
    body: new URLSearchParams({
      client_id: app.appId,
      scope: scopes.join(' '),
    }),
  });
  const payload = await readJson(response);
  if (!response.ok || !payload?.device_code) {
    throw oauthError('设备授权申请失败', response.status, payload);
  }
  const verificationUri = stringValue(payload.verification_uri) ?? '';
  const verificationUriComplete =
    stringValue(payload.verification_uri_complete) ??
    (verificationUri && payload.user_code
      ? `${verificationUri}${verificationUri.includes('?') ? '&' : '?'}user_code=${encodeURIComponent(String(payload.user_code))}`
      : verificationUri);
  return {
    deviceCode: stringValue(payload.device_code) ?? '',
    userCode: stringValue(payload.user_code) ?? '',
    verificationUri,
    verificationUriComplete,
    expiresIn: numberValue(payload.expires_in) ?? 600,
    interval: Math.max(1, numberValue(payload.interval) ?? 5),
  };
}

export async function pollDeviceToken(
  app: OAuthApp,
  deviceCode: string,
  fetchImpl: FetchImpl = fetch,
): Promise<DevicePollResult> {
  const payload = await tokenRequest(
    app,
    {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: deviceCode,
      client_id: app.appId,
    },
    fetchImpl,
  );
  if (payload.access_token) {
    return { status: 'ok', token: tokenSet(payload) };
  }
  switch (payload.error) {
    case 'authorization_pending':
      return { status: 'pending' };
    case 'slow_down':
      return { status: 'slow_down' };
    case 'expired_token':
      return { status: 'expired' };
    case 'access_denied':
      return { status: 'denied' };
    default:
      throw oauthError('设备授权轮询失败', undefined, payload);
  }
}

export async function refreshUserToken(
  app: OAuthApp,
  refreshToken: string,
  fetchImpl: FetchImpl = fetch,
): Promise<OAuthTokenSet> {
  const payload = await tokenRequest(
    app,
    {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: app.appId,
    },
    fetchImpl,
  );
  if (!payload.access_token) {
    throw oauthError('刷新用户 token 失败', undefined, payload);
  }
  const set = tokenSet(payload);
  return {
    ...set,
    // 有些响应不返回新的 refresh_token；沿用旧的。
    refreshToken: set.refreshToken || refreshToken,
  };
}

/**
 * 用网页登录 / 端内免登拿到的授权码换 user_access_token（OAuth v2）。
 *
 * 端内 JSAPI（requestAccess / requestAuthCode）的 code 不带 redirect_uri；
 * 浏览器 OAuth 回调必须带上与授权链接完全一致的 redirect_uri。
 */
export async function exchangeAuthorizationCode(
  app: OAuthApp,
  code: string,
  options: { redirectUri?: string; fetchImpl?: typeof fetch } = {},
): Promise<OAuthTokenSet> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const body: Record<string, string> = {
    grant_type: 'authorization_code',
    client_id: app.appId,
    client_secret: app.appSecret,
    code,
  };
  if (options.redirectUri) body.redirect_uri = options.redirectUri;
  const response = await fetchImpl(`${app.domain}/open-apis/authen/v2/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body),
  });
  const payload = await readJson(response);
  if (!response.ok || !payload?.access_token) {
    throw oauthError('授权码换取用户 token 失败', response.status, payload);
  }
  return tokenSet(payload);
}

export async function getOAuthUserInfo(
  app: OAuthApp,
  accessToken: string,
  fetchImpl: FetchImpl = fetch,
): Promise<OAuthUserInfo> {
  const response = await fetchImpl(`${app.domain}/open-apis/authen/v1/user_info`, {
    method: 'GET',
    headers: { authorization: `Bearer ${accessToken}` },
  });
  const payload = (await readJson(response)) as
    | (Record<string, unknown> & {
        code?: number;
        msg?: string;
        data?: Record<string, unknown>;
      })
    | undefined;
  if (!response.ok || !payload || payload.code !== 0) {
    throw new OAuthError(`读取用户信息失败: ${payload?.msg ?? response.statusText}`, {
      status: response.status,
      ...(typeof payload?.code === 'number' ? { code: String(payload.code) } : {}),
    });
  }
  const openId = stringValue(payload.data?.open_id);
  if (!openId) throw new OAuthError('用户信息响应里没有 open_id');
  const name =
    stringValue(payload.data?.name) ??
    stringValue(payload.data?.en_name);
  const avatarUrl = stringValue(payload.data?.avatar_url);
  return {
    openId,
    ...(name ? { name } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
  };
}

/**
 * 把任意 http(s) 页面包成飞书 AppLink。
 * `sidebar-semi` 在桌面端会打开内嵌侧边栏；`sidebar` 只能用于 web_app/open。
 */
export function buildAppLink(
  url: string,
  options: { mode?: string; app?: OAuthApp } = {},
): string {
  if (!/^https?:\/\//i.test(url)) {
    throw new Error('buildAppLink 需要完整的 http(s) 地址');
  }
  const applinkDomain = (options.app?.accountsDomain ?? '').includes('larksuite')
    ? 'https://applink.larksuite.com'
    : 'https://applink.feishu.cn';
  const query = new URLSearchParams([
    ['mode', options.mode ?? 'sidebar-semi'],
    ['url', url],
  ]);
  return `${applinkDomain}/client/web_url/open?${query.toString()}`;
}

async function tokenRequest(
  app: OAuthApp,
  body: Record<string, string>,
  fetchImpl: FetchImpl,
): Promise<Record<string, unknown>> {
  const response = await fetchImpl(`${app.domain}/open-apis/authen/v2/oauth/token`, {
    method: 'POST',
    headers: oauthHeaders(app),
    body: new URLSearchParams(body),
  });
  const payload = await readJson(response);
  if (!payload) {
    throw new OAuthError(`OAuth token 接口返回非 JSON（HTTP ${response.status}）`, {
      status: response.status,
    });
  }
  return payload;
}

function tokenSet(payload: Record<string, unknown>): OAuthTokenSet {
  const refreshToken = stringValue(payload.refresh_token);
  return {
    accessToken: stringValue(payload.access_token) ?? '',
    refreshToken: refreshToken ?? '',
    expiresIn: numberValue(payload.expires_in) ?? 7200,
    refreshTokenExpiresIn: numberValue(payload.refresh_token_expires_in) ?? 0,
    ...(stringValue(payload.scope) ? { scope: stringValue(payload.scope) } : {}),
    ...(stringValue(payload.token_type) ? { tokenType: stringValue(payload.token_type) } : {}),
  };
}

function oauthHeaders(app: OAuthApp): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
  };
  headers['authorization'] = basicAuth(app);
  return headers;
}

function basicAuth(app: OAuthApp): string {
  return `Basic ${Buffer.from(`${app.appId}:${app.appSecret}`).toString('base64')}`;
}

function oauthError(
  prefix: string,
  status: number | undefined,
  payload: Record<string, unknown> | undefined,
): OAuthError {
  const error = stringValue(payload?.error);
  const description =
    stringValue(payload?.error_description) ?? stringValue(payload?.msg);
  return new OAuthError(
    `${prefix}${error ? `: ${error}` : ''}${description ? ` (${description})` : ''}`,
    {
      ...(error ? { code: error } : {}),
      ...(description ? { description } : {}),
      ...(status !== undefined ? { status } : {}),
    },
  );
}

async function readJson(response: Response): Promise<Record<string, unknown> | undefined> {
  const text = await response.text();
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}
