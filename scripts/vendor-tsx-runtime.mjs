import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const targets = ['win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'];
export const cache = join('node_modules', '.journey-tsx-runtime');

function verify(bytes, integrity, name) {
  if (`sha512-${createHash('sha512').update(bytes).digest('base64')}` !== integrity) {
    throw new Error(`npm SRI 校验失败：${name}`);
  }
}

const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')).packages;
await Promise.all(targets.map(async (target) => {
  const name = `@esbuild/${target}`;
  const record = lock[`node_modules/${name}`];
  mkdirSync(cache, { recursive: true });
  const archive = join(cache, `${target}-${record.version}.tgz`);
  if (!existsSync(archive)) {
    const response = await fetch(record.resolved, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`下载 ${name} 失败：HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    verify(bytes, record.integrity, name);
    writeFileSync(archive, bytes);
  } else {
    verify(readFileSync(archive), record.integrity, name);
  }
  console.log(`[vendor] ${name}@${record.version} 已校验`);
}));
