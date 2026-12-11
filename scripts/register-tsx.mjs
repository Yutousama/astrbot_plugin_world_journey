import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const target = `${process.platform}-${process.arch}`;
const manifest = JSON.parse(readFileSync(new URL('./tsx-binaries.json', import.meta.url), 'utf8'));
if (!Object.hasOwn(manifest, target)) throw new Error(`随包 TypeScript 转换器不支持 ${target}`);
const { file, sha256 } = manifest[target];
const binary = fileURLToPath(new URL(file, import.meta.url));
const stat = lstatSync(binary);
if (!stat.isFile() || createHash('sha256').update(readFileSync(binary)).digest('hex') !== sha256) {
  throw new Error(`随包 esbuild 校验失败：${target}`);
}
// AstrBot 的 ZIP 解包可能没有恢复执行权限。
if (process.platform !== 'win32' && !(stat.mode & 0o100)) chmodSync(binary, stat.mode | 0o100);
process.env.ESBUILD_BINARY_PATH = binary;
const { register } = await import('./node_modules/tsx/dist/esm/api/index.mjs');
register({ tsconfig: false });
