import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { errorMessage } from './async.js';

/**
 * 公网 URL 校验 + 钉住解析结果直连。
 *
 * 旧实现是「先 dns.lookup 校验、再 fetch(域名)」：两次解析之间存在
 * DNS rebinding 窗口（TTL=0 记录两次返回不同地址即可绕过）。
 * 这里校验后把通过校验的地址钉住，用 http/https.request 的 lookup 钩子
 * 直接连该地址，Host/SNI 仍用原域名，保证证书与虚拟主机语义不变。
 */

export interface PinnedFetchOptions {
  timeoutMs: number;
  /** 响应体上限；超过直接中止并抛出 tooLargeMessage(limit)。 */
  maxBytes: number;
  headers?: Record<string, string>;
  allowPrivate: boolean;
  deniedMessage: (host: string) => string;
  timeoutMessage: string;
  tooLargeMessage: (limit: number) => string;
  failurePrefix: string;
}

function stripBrackets(host: string): string {
  return host.replace(/^\[|\]$/g, '');
}

/**
 * 解析并校验 URL 目标：协议与凭证检查始终执行；
 * allowPrivate 时跳过地址检查并返回空数组（表示用默认解析直连）。
 * 返回本次校验通过、应钉住直连的地址列表。
 */
export async function validatePublicUrl(
  url: URL,
  allowPrivate: boolean,
  deniedMessage: (host: string) => string,
): Promise<string[]> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`不支持 ${url.protocol} 协议`);
  }
  if (url.username || url.password) {
    throw new Error('不支持带用户名/密码的 URL');
  }
  if (allowPrivate) return [];

  const host = stripBrackets(url.hostname);
  const addresses: string[] = [];
  if (net.isIP(host)) {
    addresses.push(host);
  } else {
    try {
      const resolved = await lookup(host, { all: true });
      for (const item of resolved) addresses.push(item.address);
    } catch (error) {
      throw new Error(`无法解析域名 ${host}：${errorMessage(error)}`);
    }
  }
  if (addresses.length === 0) throw new Error(`无法解析域名 ${host}`);
  if (addresses.some(isPrivateAddress)) {
    throw new Error(deniedMessage(host));
  }
  return addresses;
}

export async function assertPublicUrl(
  url: URL,
  allowPrivate: boolean,
  deniedMessage: (host: string) => string,
): Promise<void> {
  await validatePublicUrl(url, allowPrivate, deniedMessage);
}

/** 完整解析 IPv6 为 8 组 16 位整数；无法解析返回 undefined（调用方应失败关闭）。 */
export function parseIpv6Groups(address: string): number[] | undefined {
  let addr = stripBrackets(address.trim());
  if (!addr || addr.includes('%')) return undefined;
  if (addr.includes('.')) {
    const lastColon = addr.lastIndexOf(':');
    if (lastColon < 0) return undefined;
    const octets = addr.slice(lastColon + 1).split('.');
    if (octets.length !== 4) return undefined;
    const nums: number[] = [];
    for (const octet of octets) {
      if (!/^\d{1,3}$/.test(octet)) return undefined;
      const value = Number(octet);
      if (value > 255) return undefined;
      nums.push(value);
    }
    const hi = (((nums[0] ?? 0) << 8) | (nums[1] ?? 0)).toString(16);
    const lo = (((nums[2] ?? 0) << 8) | (nums[3] ?? 0)).toString(16);
    addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return undefined;
  const parseSide = (side: string): number[] | undefined => {
    if (!side) return [];
    const groups: number[] = [];
    for (const part of side.split(':')) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return undefined;
      groups.push(Number.parseInt(part, 16));
    }
    return groups;
  };
  if (halves.length === 1) {
    const groups = parseSide(addr);
    return groups && groups.length === 8 ? groups : undefined;
  }
  const left = parseSide(halves[0] ?? '');
  const right = parseSide(halves[1] ?? '');
  if (!left || !right) return undefined;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return undefined;
  return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

function ipv4FromGroups(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isPrivateAddress(address: string): boolean {
  if (net.isIPv4(address)) return isPrivateIPv4(address);
  if (!net.isIPv6(address)) return true;
  const groups = parseIpv6Groups(address);
  if (!groups) return true;
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, g = 0, h = 0] = groups;
  if (groups.every((group) => group === 0)) return true; // ::
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0 && g === 0 && h === 1) {
    return true; // ::1
  }
  // IPv4-compatible ::a.b.c.d（已排除 :: 与 ::1）
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0) {
    return isPrivateIPv4(ipv4FromGroups(g, h));
  }
  // IPv4-translatable ::ffff:0:a.b.c.d（SIIT，URL 规范化后为 ::ffff:0:xxxx:xxxx）
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0xffff && f === 0) {
    return isPrivateIPv4(ipv4FromGroups(g, h));
  }
  // IPv4-mapped ::ffff:a.b.c.d（URL 会规范化成 ::ffff:xxxx:xxxx 形式）
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0xffff) {
    return isPrivateIPv4(ipv4FromGroups(g, h));
  }
  // NAT64 well-known prefix 64:ff9b::/96 内嵌 IPv4
  if (a === 0x64 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0) {
    return isPrivateIPv4(ipv4FromGroups(g, h));
  }
  // NAT64 local-use 64:ff9b:1::/48
  if (a === 0x64 && b === 0xff9b && c === 1) return true;
  // 丢弃前缀 100::/64
  if (a === 0x100 && b === 0 && c === 0 && d === 0) return true;
  // Teredo 2001::/32（内嵌对端 IPv4，直接拒绝）
  if (a === 0x2001 && b === 0) return true;
  // 文档前缀 2001:db8::/32
  if (a === 0x2001 && b === 0x0db8) return true;
  // 6to4 2002::/16：内嵌 IPv4 在第 2/3 组，按内嵌地址判定
  if (a === 0x2002) return isPrivateIPv4(ipv4FromGroups(b, c));
  // 6bone 3ffe::/16（已停用）
  if (a === 0x3ffe) return true;
  if ((a & 0xfe00) === 0xfc00) return true; // fc00::/7 唯一本地
  if ((a & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
  if ((a & 0xffc0) === 0xfec0) return true; // fec0::/10 站点本地（已弃用）
  if ((a >> 8) === 0xff) return true; // ff00::/8 多播
  return false;
}

export function isPrivateIPv4(address: string): boolean {
  const parts = address.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return true;
  }
  const [a = 0, b = 0] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true;
  // 198.18.0.0/15 是 RFC 2544 基准测试段。Tailscale 的 exit node 会用它
  // 承载普通公网流量，因此这里不当作内网地址；它也不是云元数据地址。
  if (a >= 224) return true;
  return false;
}

interface PinnedAttemptError extends Error {
  beforeResponse?: boolean;
}

function toHeaders(headers: http.IncomingHttpHeaders): Headers {
  const out = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    out.set(key, Array.isArray(value) ? value.join(', ') : value);
  }
  return out;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

function requestOnce(
  url: URL,
  pinnedAddress: string | undefined,
  options: PinnedFetchOptions,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;
    const hostname = stripBrackets(url.hostname);
    let settled = false;
    let received = false;
    let timedOut = false;

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };
    const succeed = (response: Response) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(response);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      req.destroy(new Error('pipe timeout'));
    }, options.timeoutMs);
    timer.unref?.();

    const pinnedLookup = (
      _hostname: string,
      _opts: unknown,
      callback: (err: NodeJS.ErrnoException | null, address: string, family: number) => void,
    ) => {
      if (pinnedAddress) {
        callback(null, pinnedAddress, net.isIPv6(pinnedAddress) ? 6 : 4);
      } else {
        callback(new Error('no pinned address') as NodeJS.ErrnoException, '', 0);
      }
    };

    const req = transport.request(
      {
        protocol: url.protocol,
        hostname,
        port: url.port ? Number(url.port) : undefined,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: { ...options.headers, host: url.host },
        ...(isHttps && !net.isIP(hostname) ? { servername: hostname } : {}),
        ...(pinnedAddress
          ? { lookup: pinnedLookup as unknown as http.RequestOptions['lookup'] }
          : {}),
      },
      (res) => {
        received = true;
        const status = res.statusCode ?? 0;
        const statusText = res.statusMessage ?? '';
        const headers = toHeaders(res.headers);
        if (REDIRECT_STATUSES.has(status)) {
          res.destroy();
          succeed(new Response(null, { status, statusText, headers }));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > options.maxBytes) {
            res.destroy();
            req.destroy();
            fail(new Error(options.tooLargeMessage(options.maxBytes)));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const body = NULL_BODY_STATUSES.has(status) ? null : Buffer.concat(chunks);
          succeed(new Response(body, { status, statusText, headers }));
        });
        res.on('error', (error) => fail(error instanceof Error ? error : new Error(String(error))));
      },
    );
    req.on('error', (error) => {
      const wrapped = (
        timedOut ? new Error(options.timeoutMessage) : error
      ) as PinnedAttemptError;
      wrapped.beforeResponse = !received && !timedOut;
      fail(wrapped);
    });
    req.end();
  });
}

/**
 * 校验后钉住已验证地址发起 GET（不跟随重定向，交给调用方逐跳重新校验）。
 * 连接阶段失败时可尝试下一个已验证地址；超时/超限/已收到响应后不换地址重试。
 */
export async function fetchPinned(url: URL, options: PinnedFetchOptions): Promise<Response> {
  const addresses = await validatePublicUrl(url, options.allowPrivate, options.deniedMessage);
  const candidates: Array<string | undefined> =
    addresses.length > 0 ? addresses : [undefined];
  let lastError: unknown;
  for (let index = 0; index < candidates.length; index += 1) {
    try {
      return await requestOnce(url, candidates[index], options);
    } catch (error) {
      lastError = error;
      const attemptError = error as PinnedAttemptError;
      if (!attemptError.beforeResponse || index + 1 >= candidates.length) break;
    }
  }
  if (lastError instanceof Error) {
    const message = lastError.message;
    if (
      message === options.timeoutMessage ||
      message === options.tooLargeMessage(options.maxBytes)
    ) {
      throw lastError;
    }
    throw new Error(`${options.failurePrefix}：${message}`);
  }
  throw new Error(`${options.failurePrefix}：${errorMessage(lastError)}`);
}
