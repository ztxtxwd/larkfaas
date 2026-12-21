import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { LARKFAAS_VERSION } from '../src/version.js';

test('LARKFAAS_VERSION stays in sync with package.json', () => {
  const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  const pkg = JSON.parse(raw) as { version?: unknown };
  assert.equal(LARKFAAS_VERSION, pkg.version);
});
