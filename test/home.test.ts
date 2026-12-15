import assert from 'node:assert/strict';
import test from 'node:test';
import { renderHomePage } from '../src/http/home.js';

const paths = {
  jsapi: '/api/auth/feishu/jsapi',
  login: '/auth/feishu/login',
  logout: '/api/auth/logout',
  home: '/',
};

test('anonymous homepage shows the login button and auto-login config', () => {
  const html = renderHomePage({
    appId: 'cli_test',
    jssdkUrl: 'https://lf-scm-cn.feishucdn.com/lark/op/h5-js-sdk-1.5.30.js',
    authenticated: false,
    autoLogin: true,
    paths,
  });
  assert.match(html, /使用飞书登录/);
  assert.match(html, /"autoLogin":true/);
  assert.match(html, /"appId":"cli_test"/);
  assert.doesNotMatch(html, /secret/);
});

test('authenticated homepage escapes user fields', () => {
  const html = renderHomePage({
    appId: 'cli_test',
    jssdkUrl: 'https://lf-scm-cn.feishucdn.com/lark/op/h5-js-sdk-1.5.30.js',
    authenticated: true,
    autoLogin: false,
    user: {
      openId: 'ou_<script>',
      name: '<img src=x onerror=alert(1)>',
      avatarUrl: 'javascript:alert(1)',
    },
    paths,
  });
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /<script>ou_/);
  assert.doesNotMatch(html, /javascript:alert/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /ou_&lt;script&gt;/);
  assert.match(html, /退出登录/);
});
