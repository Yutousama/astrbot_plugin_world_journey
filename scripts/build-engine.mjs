#!/usr/bin/env node
/**
 * 构建 sidecar 与更新器。
 *
 * 重要：sidecar **不再把 raw 打包进去**。安装后的插件用 `plugin/raw/` 的上游源码
 * 运行时加载，所以更新源码只需换 `raw/` 并重启 sidecar，不用重新打包 adapter。
 * 生产 sidecar 用随包的 tsx/esbuild JS 转换上游 TS；esbuild 的原生二进制由用户在需要时
 * 通过 `/journey_update_tsx` 显式下载，构建产物不携带任何平台二进制。
 *
 * 产物：
 *   plugin/.../engine/sidecar.mjs   adapter 套壳（动态 import raw）
 *   plugin/.../engine/update.mjs    npm registry 更新器
 *   plugin/.../engine/tsx-runtime.json  转译器清单（各平台下载地址与校验值）
 *   plugin/.../raw/                 上游源码副本（运行时加载/更新目标）
 *   plugin/.../engine/upstream.json 版本/hash
 */
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileHashes, hashOfFiles, readJson } from './lib/upstream.mjs';

const root = process.cwd();
const rawDir = join(root, 'raw');
const pluginDir = join(root, 'plugin', 'astrbot_plugin_world_journey');
const engineDir = join(pluginDir, 'engine');
const pluginRaw = join(pluginDir, 'raw');
const pkg = readJson(join(rawDir, 'package.json'));
const version = typeof pkg.version === 'string' ? pkg.version : 'unknown';
const selfPkg = readJson(join(root, 'package.json'));
const selfVersion = typeof selfPkg.version === 'string' ? selfPkg.version : 'unknown';

// 足迹页的文件都落在插件静态目录，不修改 raw；日常构建使用已提交的离线归属表。
for (const script of ['build-footprint-assets.mjs', 'build-geo-index.mjs']) {
  const generated = spawnSync(process.execPath, [join(root, 'scripts', script)], { cwd: root, stdio: 'inherit' });
  if (generated.status !== 0) {
    console.error(`[build] ${script} 失败`);
    process.exit(generated.status ?? 1);
  }
}

const before = fileHashes(rawDir);
const beforeHash = hashOfFiles(before);
console.log(`[build] 上游 ${version}，${Object.keys(before).length} 个文件，hash ${beforeHash.slice(0, 12)}…`);

const lock = readJson(join(root, 'package-lock.json')).packages;
const esbuildPackage = readJson(join(root, 'node_modules', 'esbuild', 'package.json'));
const tsxPackage = readJson(join(root, 'node_modules', 'tsx', 'package.json'));
const platforms = ['win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'];
// 随包只带清单，不带二进制：/journey_update_tsx 由用户显式触发、只下载当前平台。
const runtimePlatforms = {};
for (const platform of platforms) {
  const record = lock[`node_modules/@esbuild/${platform}`];
  if (!record || record.version !== esbuildPackage.version) {
    throw new Error(`${platform} 与锁文件的 esbuild 版本不一致`);
  }
  if (typeof record.integrity !== 'string' || !record.integrity.startsWith('sha512-')) {
    throw new Error(`${platform} 缺少 sha512 integrity`);
  }
  const relative = platform.startsWith('win32-') ? 'esbuild.exe' : 'bin/esbuild';
  const sha256 = esbuildPackage['esbuild.binaryHashes']?.[`@esbuild/${platform}/${relative}`];
  if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error(`${platform} 缺少官方的二进制 SHA-256`);
  }
  runtimePlatforms[platform] = {
    tarball: `@esbuild/${platform}/-/${platform}-${record.version}.tgz`,
    integrity: record.integrity,
    member: `package/${relative}`,
    sha256,
  };
}
for (const name of ['tsx', 'esbuild']) {
  const installed = readJson(join(root, 'node_modules', name, 'package.json'));
  if (installed.version !== lock[`node_modules/${name}`].version) throw new Error(`${name} 版本与锁文件不匹配`);
}

for (const dir of [pluginDir, engineDir]) mkdirSync(dir, { recursive: true });
rmSync(engineDir, { recursive: true, force: true });
mkdirSync(engineDir, { recursive: true });

const baseOptions = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: 'linked',
  legalComments: 'inline',
  logLevel: 'info',
  absWorkingDir: root,
  // 版本号只在构建时注入一次，避免 adapter 里再写死一份。
  define: { __BRIDGE_VERSION__: JSON.stringify(selfVersion) },
};
try {
  await build({
    ...baseOptions,
    entryPoints: [join(root, 'adapter', 'cli.ts')],
    outfile: join(engineDir, 'sidecar.mjs'),
  });
  await build({
    ...baseOptions,
    entryPoints: [join(root, 'adapter', 'update.ts')],
    outfile: join(engineDir, 'update.mjs'),
  });
} catch (e) {
  console.error('[build] esbuild 失败：', e instanceof Error ? e.message : e);
  process.exit(1);
}

// 上游源码副本：运行时由 JOURNEY_RAW_DIR 指向这里；更新器也替换这里。
rmSync(pluginRaw, { recursive: true, force: true });
cpSync(rawDir, pluginRaw, { recursive: true });
// 更新器/诊断也会读插件根这份；保留一份 ENV_PROMPT 方便人工查看。
cpSync(join(rawDir, 'ENV_PROMPT.md'), join(pluginDir, 'ENV_PROMPT.md'));
cpSync(join(rawDir, 'ENV_PROMPT.md'), join(root, 'ENV_PROMPT.md'));
rmSync(join(pluginDir, 'package.json'), { force: true });
const notice = join(root, 'THIRD_PARTY_NOTICES.md');
if (existsSync(notice)) cpSync(notice, join(pluginDir, 'THIRD_PARTY_NOTICES.md'));

// 保留旧构建的 amaro 产物。新 sidecar 使用下方的 tsx/esbuild。
const amaroSrc = join(root, 'node_modules', 'amaro', 'dist');
const amaroDst = join(engineDir, 'amaro');
if (!existsSync(amaroSrc)) {
  rmSync(engineDir, { recursive: true, force: true });
  console.error('[build] 找不到 node_modules/amaro（先 npm install）；Node 26+ 会起不来。');
  process.exit(1);
}
cpSync(amaroSrc, amaroDst, { recursive: true });
// dist/LICENSE 是打包进去的 SWC（Apache-2.0）；amaro 本身是 MIT，单独再放一份。
const amaroLicense = join(root, 'node_modules', 'amaro', 'LICENSE.md');
if (existsSync(amaroLicense)) cpSync(amaroLicense, join(amaroDst, 'LICENSE-amaro.md'));
const amaroFiles = Object.keys(fileHashes(amaroDst)).length;
console.log(`[build] 转换器 engine/amaro：${amaroFiles} 个文件`);

const runtime = join(engineDir, 'node_modules');
for (const [name, files] of Object.entries({
  tsx: ['package.json', 'dist', 'LICENSE'],
  esbuild: ['package.json', 'lib/main.js', 'LICENSE.md'],
})) {
  for (const file of files) {
    const dest = join(runtime, name, file);
    mkdirSync(join(dest, '..'), { recursive: true });
    cpSync(join(root, 'node_modules', name, file), dest, { recursive: true });
  }
}
writeFileSync(
  join(engineDir, 'tsx-runtime.json'),
  `${JSON.stringify({
    tsx: tsxPackage.version,
    esbuild: esbuildPackage.version,
    platforms: runtimePlatforms,
  }, null, 2)}\n`,
  'utf8',
);
cpSync(join(root, 'scripts', 'register-tsx.mjs'), join(engineDir, 'register-tsx.mjs'));
console.log(`[build] 转译器清单：tsx ${tsxPackage.version} / esbuild ${esbuildPackage.version}，${Object.keys(runtimePlatforms).length} 个平台按需下载`);

const after = fileHashes(rawDir);
const afterHash = hashOfFiles(after);
if (afterHash !== beforeHash) {
  rmSync(engineDir, { recursive: true, force: true });
  rmSync(pluginRaw, { recursive: true, force: true });
  console.error('[build] raw/ 在构建过程中被改动；已删除产物。raw 必须只读。');
  process.exit(1);
}

writeFileSync(
  join(engineDir, 'upstream.json'),
  `${JSON.stringify({
    package: typeof pkg.name === 'string' ? pkg.name : 'coopani-world-journey',
    version,
    sha256: beforeHash,
    fileCount: Object.keys(before).length,
    builtAt: new Date().toISOString(),
    bridgeVersion: selfVersion,
  }, null, 2)}\n`,
  'utf8',
);

const sidecarSize = readFileSync(join(engineDir, 'sidecar.mjs')).length;
const updaterSize = readFileSync(join(engineDir, 'update.mjs')).length;
console.log(`[build] sidecar ${(sidecarSize / 1024).toFixed(1)} KB；update ${(updaterSize / 1024).toFixed(1)} KB`);
console.log(`[build] 上游源码副本 ${pluginRaw}`);
console.log(`[build] 上游 ${version}；raw hash 未变。`);
