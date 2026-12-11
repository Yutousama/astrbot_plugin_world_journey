import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const engine = join(process.cwd(), 'plugin', 'astrbot_plugin_world_journey', 'engine');
const manifestPath = join(engine, 'tsx-runtime.json');

test('构建产物不再携带平台二进制，只留按需下载清单', { skip: !existsSync(manifestPath) }, () => {
  assert.equal(existsSync(join(engine, 'tsx-bin')), false, '不得再把 esbuild 平台二进制打进插件');
  assert.equal(existsSync(join(engine, 'tsx-binaries.json')), false, '旧的二进制清单应已移除');

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    tsx?: string;
    esbuild?: string;
    platforms?: Record<string, { tarball?: string; integrity?: string; member?: string; sha256?: string }>;
  };
  assert.match(manifest.tsx ?? '', /^\d+\.\d+\.\d+$/);
  assert.match(manifest.esbuild ?? '', /^\d+\.\d+\.\d+$/);
  const platforms = manifest.platforms ?? {};
  assert.deepEqual(
    Object.keys(platforms).sort(),
    ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64'],
  );
  for (const [name, entry] of Object.entries(platforms)) {
    const binary = name.startsWith('win32-') ? 'esbuild.exe' : 'bin/esbuild';
    assert.equal(entry.tarball, `@esbuild/${name}/-/${name}-${manifest.esbuild}.tgz`);
    assert.match(entry.integrity ?? '', /^sha512-[A-Za-z0-9+/=]+$/, name);
    assert.equal(entry.member, `package/${binary}`, name);
    assert.match(entry.sha256 ?? '', /^[a-f0-9]{64}$/, name);
  }
});

test('随包 tsx/esbuild 的 JS 部分仍在，且入口文件存在', { skip: !existsSync(manifestPath) }, () => {
  assert.ok(existsSync(join(engine, 'register-tsx.mjs')));
  assert.ok(existsSync(join(engine, 'node_modules', 'tsx', 'dist', 'esm', 'api', 'index.mjs')));
  assert.ok(existsSync(join(engine, 'node_modules', 'esbuild', 'lib', 'main.js')));
});