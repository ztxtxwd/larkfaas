import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const cli = path.join(root, 'packages/create-larkfaas/bin/create-larkfaas.js');

async function runCli(args: string[], cwd: string) {
  return execFileAsync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
}

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'larkfaas-scaffold-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('scaffold creates a basic project depending on larkfaas', async () => {
  await withTempDir(async (dir) => {
    const { stdout } = await runCli(
      ['My_Bot', '--larkfaas', 'file:/tmp/larkfaas'],
      dir,
    );
    assert.match(stdout, /已创建 my-bot/);

    const projectDir = path.join(dir, 'My_Bot');
    const pkg = JSON.parse(await readFile(path.join(projectDir, 'package.json'), 'utf8')) as {
      name: string;
      scripts: Record<string, string>;
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    assert.equal(pkg.name, 'my-bot');
    assert.equal(pkg.dependencies.larkfaas, 'file:/tmp/larkfaas');
    assert.equal(pkg.scripts.build, 'larkfaas build');
    assert.ok(pkg.devDependencies.tsx);
    assert.ok(pkg.devDependencies.typescript);

    const main = await readFile(path.join(projectDir, 'src/main.ts'), 'utf8');
    assert.match(main, /from 'larkfaas'/);
    assert.match(main, /runLarkBot/);
    assert.match(main, /appName: 'my-bot'/);
    assert.doesNotMatch(main, /\{\{/);

    const prompt = await readFile(path.join(projectDir, 'src/prompt.ts'), 'utf8');
    assert.match(prompt, /my-bot/);
    assert.doesNotMatch(prompt, /\{\{/);

    const build = await stat(path.join(projectDir, 'build.sh'));
    assert.ok((build.mode & 0o111) !== 0);
    assert.match(await readFile(path.join(projectDir, '.gitignore'), 'utf8'), /node_modules\//);
    const faas = await readFile(path.join(projectDir, '.faas/config'), 'utf8');
    assert.match(faas, /name: my-bot/);
    assert.match(faas, /runtime: native-node\.js\.20\.x/);
    assert.match(await readFile(path.join(projectDir, '.env.example'), 'utf8'), /LARK_APP_ID=/);

    // README 等共享文件里的占位符都已被替换。
    for (const file of ['README.md', 'package.json', 'src/prompt.ts', '.faas/config']) {
      const content = await readFile(path.join(projectDir, file), 'utf8');
      assert.doesNotMatch(content, /\{\{[A-Za-z0-9_]+\}\}/, file);
    }
  });
});

test('scaffold web template adds a configureWeb example', async () => {
  await withTempDir(async (dir) => {
    await runCli(['demo-web', '--template', 'web'], dir);
    const projectDir = path.join(dir, 'demo-web');
    const main = await readFile(path.join(projectDir, 'src/main.ts'), 'utf8');
    assert.match(main, /configureWeb/);
    const web = await readFile(path.join(projectDir, 'src/web.ts'), 'utf8');
    assert.match(web, /export const configureWeb: ConfigureWeb/);
    assert.match(web, /\/api\/hello/);
    assert.match(web, /readSession/);
    assert.doesNotMatch(web, /\{\{/);

    const pkg = JSON.parse(await readFile(path.join(projectDir, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    assert.match(pkg.dependencies.larkfaas ?? '', /^\^\d+\.\d+\.\d+$/);
  });
});

test('scaffold refuses non-empty directories unless --force is passed', async () => {
  await withTempDir(async (dir) => {
    const target = path.join(dir, 'existing');
    await mkdir(target);
    await writeFile(path.join(target, 'keep.txt'), 'keep', 'utf8');
    await assert.rejects(runCli(['existing'], dir), /目标目录已存在且非空/);
    assert.deepEqual((await readdir(target)).sort(), ['keep.txt'], 'should not write on refusal');

    await runCli(['existing', '--force'], dir);
    const entries = await readdir(target);
    assert.ok(entries.includes('keep.txt'));
    assert.ok(entries.includes('package.json'));
  });
});
