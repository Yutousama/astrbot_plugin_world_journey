import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const target = `${process.platform}-${process.arch}`;
const manifest = JSON.parse(readFileSync(new URL('./tsx-runtime.json', import.meta.url), 'utf8'));
const entry = manifest.platforms?.[target];
if (!entry) {
  throw new Error(`完整转译器不支持当前平台 ${target}（只覆盖 win32/linux/darwin 的 x64 与 arm64）`);
}
const raw = process.env.JOURNEY_TSX_BIN?.trim();
if (!raw) throw new Error('JOURNEY_TSX_BIN 未设置：尚未下载完整转译器');
const binary = resolve(raw);
let stat;
try {
  stat = lstatSync(binary);
} catch {
  throw new Error(`完整转译器文件不存在：${binary}`);
}
if (!stat.isFile() || createHash('sha256').update(readFileSync(binary)).digest('hex') !== entry.sha256) {
  throw new Error(`完整转译器校验失败：${target}`);
}
// AstrBot 的 ZIP 解包可能没有恢复执行权限；只补这一个受校验的文件。
if (process.platform !== 'win32' && !(stat.mode & 0o100)) chmodSync(binary, stat.mode | 0o100);
process.env.ESBUILD_BINARY_PATH = binary;
const { register } = await import('./node_modules/tsx/dist/esm/api/index.mjs');
register({ tsconfig: false });