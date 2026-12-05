import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
  symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createLogger } from '../adapter/host.ts';
import { createSidecarLogWriter, maintainSidecarLog, startSidecarLogMaintenance } from '../adapter/sidecar-log.ts';

const HOUR = 3_600_000;
const line = (ts: number, text: string): string => `${new Date(ts).toISOString()} [INFO] ${text}\n`;
const local = (year: number, month: number, day: number, hour: number): number => new Date(year, month - 1, day, hour).getTime();

function fixture(t: TestContext): { dir: string; logs: string; active: string } {
  const dir = mkdtempSync(join(tmpdir(), 'journey-sidecar-log-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logs = join(dir, 'logs');
  mkdirSync(logs);
  return { dir, logs, active: join(logs, 'sidecar.log') };
}

function contents(path: string): string {
  return readFileSync(path, 'utf8');
}

function setMtime(path: string, time: number): void {
  utimesSync(path, new Date(time), new Date(time));
}

test('迁移跨月活跃日志：以真实条目时间保留恰满 72 小时并保持多行内容', (t) => {
  const { dir, logs, active } = fixture(t);
  const now = local(2026, 2, 2, 5);
  const cutoff = now - 72 * HOUR;
  const boundary = line(cutoff, '边界条目\n堆栈第二行');
  const recent = line(local(2026, 2, 1, 3), '昨日凌晨仍属于前一日志日');
  const current = line(now, '当天条目');
  const expiredArchive = join(logs, 'sidecar.2026-01-25.log');
  const boundaryArchive = join(logs, 'sidecar.2026-01-30.log');
  writeFileSync(expiredArchive, line(cutoff - 1, '归档已过期'));
  const existing = line(cutoff, '边界日归档中的现存日志');
  writeFileSync(boundaryArchive, line(cutoff - 1, '边界日归档中的过期日志') + existing);
  writeFileSync(active, line(local(2026, 1, 10, 19), '旧月') + line(cutoff - 1, '已过期\n旧堆栈') + boundary + recent + current);
  // 文件刚写入，验证不是仅依赖 mtime 判断整份日志要不要清理。
  setMtime(active, now);

  maintainSidecarLog(dir, now);
  assert.equal(contents(active), current);
  assert.equal(contents(boundaryArchive), existing + boundary);
  assert.equal(contents(join(logs, 'sidecar.2026-01-31.log')), recent);
  assert.equal(existsSync(expiredArchive), false);

  maintainSidecarLog(dir, now + 1);
  assert.equal(existsSync(boundaryArchive), false);
  assert.equal(contents(active), current);
});

test('持续写入时到了本机 04:00 归档，最早日志不会因文件不断更新而永久保留', (t) => {
  const { dir, logs, active } = fixture(t);
  const write = createSidecarLogWriter(dir);
  const first = local(2026, 2, 1, 3) + 59 * 60_000;
  const rotation = first + 60_000;
  const append = (ts: number, text: string): void => write(line(ts, text).trimEnd(), ts);
  append(first, '轮转前');
  append(rotation, '轮转后');
  const oldest = join(logs, 'sidecar.2026-01-31.log');
  assert.equal(contents(oldest), line(first, '轮转前'));
  assert.equal(contents(active), line(rotation, '轮转后'));

  for (let elapsed = 1; elapsed <= 96; elapsed++) append(rotation + elapsed * HOUR, `持续写入 ${elapsed}`);
  assert.equal(existsSync(oldest), false);
  assert.match(contents(active), /持续写入 96/);
});

test('无时间戳旧前缀的迁移时间不会被后续写入刷新', (t) => {
  const { dir, logs, active } = fixture(t);
  const now = local(2026, 2, 2, 6);
  writeFileSync(active, '旧行无时间戳\n');
  setMtime(active, now - HOUR);
  const write = createSidecarLogWriter(dir);
  write(line(now, '新条目').trimEnd(), now);
  assert.match(contents(active), /^\S+ \[INFO\] 旧主日志.*\n旧行无时间戳\n/m);
  maintainSidecarLog(dir, now + 72 * HOUR);
  assert.equal(contents(join(logs, 'sidecar.2026-02-02.log')), line(now, '新条目'));
});

test('只清理严格命名的普通文件；保留 events、软链、硬链、异常归档和新临时文件', (t) => {
  const { dir, logs, active } = fixture(t);
  const now = local(2026, 2, 2, 5);
  const old = line(now - 80 * HOUR, '不应触碰');
  const suffix = '.00000000-0000-4000-8000-000000000000.tmp';
  const expiredTmp = join(logs, `sidecar.log${suffix}`);
  const freshTmp = join(logs, `sidecar.2026-01-20.log${suffix}`);
  const foreign = [
    join(dir, 'events.jsonl'), join(logs, 'events.jsonl'), join(logs, 'sidecar.log.1'),
    join(logs, 'sidecar.2026-02-30.log'), join(logs, `sidecar.2026-02-30.log${suffix}`),
    join(logs, 'sidecar.log.other.tmp'), freshTmp,
  ];
  if (process.platform !== 'win32') foreign.push(join(logs, 'sidecar.2026-01-20.log\n'));
  for (const path of [...foreign, expiredTmp]) {
    writeFileSync(path, old);
    setMtime(path, now - 80 * HOUR);
  }
  setMtime(freshTmp, now);
  const hard = join(logs, 'sidecar.2026-01-15.log');
  const target = foreign[0]!;
  linkSync(target, hard);
  const occupied = join(logs, 'sidecar.2026-02-01.log');
  mkdirSync(occupied);
  const link = join(logs, 'sidecar.2026-01-16.log');
  try {
    symlinkSync(target, link, 'file');
    symlinkSync(target, active, 'file');
  } catch (err) {
    // Windows 未启用开发者模式时可能无法创建文件符号链接。
    if (process.platform !== 'win32' || (err as NodeJS.ErrnoException).code !== 'EPERM') throw err;
  }
  maintainSidecarLog(dir, now);
  createSidecarLogWriter(dir)(line(now, '不会写到链接目标').trimEnd(), now);
  for (const path of [...foreign, hard]) assert.equal(contents(path), old);
  assert.equal(existsSync(expiredTmp), false);
  assert.ok(lstatSync(occupied).isDirectory());
  if (existsSync(link)) assert.ok(lstatSync(link).isSymbolicLink());
});

test('归档路径异常时保留未过期记录并继续清理已过期内容', (t) => {
  const { dir, logs, active } = fixture(t);
  const now = local(2026, 2, 2, 5);
  mkdirSync(join(logs, 'sidecar.2026-02-01.log'));
  const yesterday = line(now - 24 * HOUR, '归档失败仍保留');
  const today = line(now, '当天');
  writeFileSync(active, line(now - 80 * HOUR, '已过期') + yesterday + today);
  assert.doesNotThrow(() => maintainSidecarLog(dir, now));
  assert.equal(contents(active), yesterday + today);
});

test('普通 logger 无定时器，生产计时器按日重复、unref 且可停止', (t) => {
  const { dir, active } = fixture(t);
  const now = local(2026, 2, 2, 3) + 59 * 60_000;
  const reset = t.mock.method(Date, 'now', () => now);
  const timer = { unref: t.mock.fn() };
  const set = t.mock.method(globalThis, 'setTimeout', (_callback: () => void, _delay: number) => timer);
  const clear = t.mock.method(globalThis, 'clearTimeout', () => {});
  const logger = createLogger(dir, { echo: false });
  logger.info('调用 logger 无后台计时器');
  assert.equal(set.mock.callCount(), 0);
  assert.equal(contents(active), line(now, '调用 logger 无后台计时器'));

  // 启动时即时执行，不依赖产生新日志。
  writeFileSync(active, line(now - 80 * HOUR, '启动时已过期'));
  const stop = startSidecarLogMaintenance(dir);
  assert.equal(existsSync(active), false);
  assert.equal(set.mock.callCount(), 1);
  const [callback, delay] = set.mock.calls[0]!.arguments;
  assert.equal(delay, 60_000);
  assert.equal(timer.unref.mock.callCount(), 1);

  writeFileSync(active, line(now - 72 * HOUR, '下一天到期'));
  reset.mock.mockImplementation(() => now + 60_000);
  callback();
  assert.equal(existsSync(active), false);
  assert.equal(set.mock.callCount(), 2);
  assert.equal(timer.unref.mock.callCount(), 2);
  stop();
  assert.deepEqual(clear.mock.calls[0]!.arguments, [timer]);
});

test('真实 unref 计时器不阻止短命 Node 进程退出', (t) => {
  const { dir } = fixture(t);
  const url = new URL('../adapter/sidecar-log.ts', import.meta.url).href;
  const proc = spawnSync(process.execPath, [
    '--import', 'tsx', '--input-type=module', '--eval',
    `import {startSidecarLogMaintenance} from ${JSON.stringify(url)}; startSidecarLogMaintenance(${JSON.stringify(dir)});`,
  ], { timeout: 5_000, encoding: 'utf8' });
  assert.ifError(proc.error);
  assert.equal(proc.status, 0, proc.stderr);
});
