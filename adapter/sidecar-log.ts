import { randomUUID } from 'node:crypto';
import {
  appendFileSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync,
  readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync, type Stats,
} from 'node:fs';
import { join } from 'node:path';

const RETENTION_MS = 72 * 60 * 60 * 1000;
const ROTATION_HOUR = 4;
const ACTIVE = 'sidecar.log';
const ARCHIVE = /^sidecar\.(\d{4}-\d{2}-\d{2})\.log(?![\s\S])/;
const TEMP = /^(sidecar(?:\.\d{4}-\d{2}-\d{2})?\.log)\.[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\.tmp(?![\s\S])/;
const HEADER = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z(?= \[(?:INFO|WARN|ERROR|DEBUG)\] )/;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

/** 本机日历的凌晨 04:00 是日志日界；保留时长仍按实际经过的毫秒算。 */
function dayKey(ms: number): string {
  const date = new Date(ms);
  if (date.getHours() < ROTATION_HOUR) date.setDate(date.getDate() - 1);
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function delayUntilNextRotation(ms: number): number {
  const next = new Date(ms);
  next.setHours(ROTATION_HOUR, 0, 0, 0);
  if (next.getTime() <= ms) {
    next.setDate(next.getDate() + 1);
    next.setHours(ROTATION_HOUR, 0, 0, 0);
  }
  return next.getTime() - ms;
}

function statIfPresent(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

function isOwnFile(stat: Stats): boolean {
  // 不接触符号链接、目录、设备文件，或可能指向外部数据的硬链接。
  return stat.isFile() && stat.nlink === 1;
}

function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function sameSnapshot(a: Stats, b: Stats): boolean {
  return sameFile(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

interface LogContents {
  readonly bytes: Buffer;
  readonly stat: Stats;
}

function readLog(path: string): LogContents | undefined {
  const before = statIfPresent(path);
  if (!before) return undefined;
  if (!isOwnFile(before)) throw new Error('不是独立的普通日志文件');
  const fd = openSync(path, constants.O_RDONLY | NOFOLLOW | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!isOwnFile(stat) || !sameSnapshot(before, stat)) throw new Error('日志读取前已变化');
    return { bytes: readFileSync(fd), stat };
  } finally {
    closeSync(fd);
  }
}

function checkSnapshot(path: string, before?: Stats): void {
  const current = statIfPresent(path);
  if (before ? !current || !isOwnFile(current) || !sameSnapshot(before, current) : current) {
    throw new Error('日志在维护期间已变化');
  }
}

/** 文件写完才替换原件；不原地截断，避免失败时只剩部分日志。 */
function replaceLog(path: string, segments: readonly Buffer[], before?: Stats): void {
  if (segments.length === 0) {
    if (before) {
      checkSnapshot(path, before);
      unlinkSync(path);
    }
    return;
  }
  const temp = `${path}.${randomUUID()}.tmp`;
  let created = false;
  try {
    const fd = openSync(temp, 'wx', before ? before.mode & 0o777 : 0o600);
    created = true;
    try {
      for (const segment of segments) writeFileSync(fd, segment);
    } finally {
      closeSync(fd);
    }
    checkSnapshot(path, before);
    renameSync(temp, path);
    created = false;
  } finally {
    if (created) unlinkSync(temp);
  }
}

interface Entry {
  readonly time: number;
  readonly bytes: Buffer;
  readonly offset: number;
  readonly legacy?: true;
}

/** 按行识别时间戳，保留原始字节和多行消息，不对整个历史日志做文本解码。 */
function* entries(log: LogContents, now: number): Generator<Entry> {
  let start = 0;
  let time = Math.min(log.stat.mtimeMs, now);
  let known = false;
  for (let offset = 0; offset < log.bytes.length;) {
    const end = log.bytes.indexOf(10, offset);
    const header = log.bytes.toString('latin1', offset, Math.min(offset + 33, end === -1 ? log.bytes.length : end));
    const stampText = HEADER.exec(header)?.[0];
    if (stampText) {
      const stamp = Date.parse(stampText);
      if (Number.isFinite(stamp) && new Date(stamp).toISOString() === stampText) {
        if (offset > start) yield entry(offset);
        start = offset;
        time = stamp;
        known = true;
      }
    }
    if (end === -1) break;
    offset = end + 1;
  }
  if (start < log.bytes.length) yield entry(log.bytes.length);

  function entry(end: number): Entry {
    const bytes = log.bytes.subarray(start, end);
    if (known) return { time, bytes, offset: start };
    // 旧日志开头可能没有时间戳；固定采用迁移前 mtime，避免后续追加令它永久年轻。
    return {
      time,
      offset: start,
      legacy: true,
      bytes: Buffer.concat([Buffer.from(`${new Date(time).toISOString()} [INFO] 旧主日志（原条目无时间戳）\n`), bytes]),
    };
  }
}

function validArchive(name: string): boolean {
  const day = ARCHIVE.exec(name)?.[1];
  if (!day) return false;
  const ms = Date.parse(`${day}T00:00:00.000Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day;
}

function endedLine(segments: readonly Buffer[]): Buffer[] {
  const last = segments.at(-1);
  return last && last.length > 0 && last[last.length - 1] !== 10
    ? [...segments, Buffer.from('\n')]
    : [...segments];
}

/** `logs` 自身不得是链接；允许调用者从挂载路径等访问其数据目录。 */
function logDir(dataDir: string, create: boolean): string | undefined {
  const dir = join(dataDir, 'logs');
  if (create) mkdirSync(dir, { recursive: true });
  return statIfPresent(dir)?.isDirectory() ? dir : undefined;
}

/** 启动、日界和无定时调度的 logger 首次写入时均可安全执行。 */
export function maintainSidecarLog(dataDir: string, now = Date.now()): void {
  try {
    const dir = logDir(dataDir, false);
    if (!dir) return;
    const cutoff = now - RETENTION_MS;
    const today = dayKey(now);
    const active = join(dir, ACTIVE);
    // 逐文件隔离异常，不能让同名软链接或损坏的归档阻止其余文件清理。
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      try {
        const tempBase = TEMP.exec(name)?.[1];
        if (tempBase && (tempBase === ACTIVE || validArchive(tempBase))) {
          const stat = statIfPresent(path);
          if (stat && isOwnFile(stat) && stat.mtimeMs < cutoff) {
            checkSnapshot(path, stat);
            unlinkSync(path);
          }
          continue;
        }
        if (!validArchive(name)) continue;
        const log = readLog(path);
        if (!log) continue;
        const kept = [...entries(log, now)].filter((entry) => entry.time >= cutoff);
        if (kept.some((entry) => entry.legacy) || kept.reduce((size, entry) => size + entry.bytes.length, 0) !== log.bytes.length) {
          replaceLog(path, kept.map((entry) => entry.bytes), log.stat);
        }
      } catch {
        // 本文件异常；仍应处理其他归档和活跃日志。
      }
    }

    const log = readLog(active);
    if (!log || !log.bytes.length) return;
    const retained: Entry[] = [];
    const archived = new Map<string, Entry[]>();
    for (const entry of entries(log, now)) {
      if (entry.time < cutoff) continue;
      const day = dayKey(entry.time);
      if (day >= today) {
        retained.push(entry);
      } else {
        const group = archived.get(day);
        if (group) group.push(entry);
        else archived.set(day, [entry]);
      }
    }
    for (const [day, records] of archived) {
      const path = join(dir, `sidecar.${day}.log`);
      try {
        checkSnapshot(active, log.stat);
        const old = readLog(path);
        replaceLog(path, [
          ...endedLine(old?.bytes.length ? [old.bytes] : []), ...records.map((entry) => entry.bytes),
        ], old?.stat);
      } catch {
        // 归档失败时将未过期的记录留在活跃文件，不丢数据。
        retained.push(...records);
      }
    }
    if (retained.some((entry) => entry.legacy) || retained.reduce((size, entry) => size + entry.bytes.length, 0) !== log.bytes.length || archived.size
      || log.bytes.at(-1) !== 10) {
      retained.sort((a, b) => a.offset - b.offset);
      replaceLog(active, endedLine(retained.map((entry) => entry.bytes)), log.stat);
    }
  } catch {
    // 维护失败不能影响旅行或使启动失败。
  }
}

/** 只由长寿命的 serve 入口调用，返回幂等的停止函数。 */
export function startSidecarLogMaintenance(dataDir: string): () => void {
  maintainSidecarLog(dataDir);
  let timer: ReturnType<typeof setTimeout>;
  const schedule = (): void => {
    timer = setTimeout(() => {
      maintainSidecarLog(dataDir);
      schedule();
    }, delayUntilNextRotation(Date.now()));
    timer.unref();
  };
  schedule();
  return () => clearTimeout(timer);
}

/** logger 不持有定时器；即使不是生产服务，也能在首次写入和跨日时维护。 */
export function createSidecarLogWriter(dataDir: string): (line: string, now: number) => void {
  let lastDay: string | undefined;
  return (line, now) => {
    try {
      const day = dayKey(now);
      if (day !== lastDay) {
        maintainSidecarLog(dataDir, now);
        lastDay = day;
      }
      const dir = logDir(dataDir, true);
      if (!dir) return;
      const path = join(dir, ACTIVE);
      const before = statIfPresent(path);
      if (before && !isOwnFile(before)) return;
      const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | NOFOLLOW | (constants.O_NONBLOCK ?? 0), 0o600);
      try {
        const opened = fstatSync(fd);
        const current = lstatSync(path);
        if (isOwnFile(opened) && isOwnFile(current) && sameFile(opened, current) && (!before || sameFile(opened, before))) {
          appendFileSync(fd, `${line}\n`, 'utf8');
        }
      } finally {
        closeSync(fd);
      }
    } catch {
      // 日志写不进去不影响旅行。
    }
  };
}
