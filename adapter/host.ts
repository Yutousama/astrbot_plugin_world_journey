/**
 * 本地宿主 —— 把上游 `WorldHost` 落成本地文件。
 *
 * 上游主要调用 `host.log` 和 `host.pushEvent(event, { trigger })`；`pushEvent` 返回的
 * `{ blobs: [{ handle }] }` 会被上游 `maybePhoto` 当成照片句柄。这里用
 * `LocalMediaStore` 写 `<dataDir>/media/`，句柄就是文件名。
 *
 * 上游对可选宿主能力用 `typeof host.xxx === 'function'` 探测。**不存在的成员必须返回
 * undefined**（不能包成 no-op 函数），否则上游会以为撤回/后台认知等能力可用。
 */
import { EventLog, type EventPhoto, type EventRecord, type TriggerMode } from './events.ts';
import { LocalMediaStore } from './media.ts';
import { createSidecarLogWriter } from './sidecar-log.ts';
import type { EventSceneMetadata } from './photo-events.ts';

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
  debug(msg: string): void;
}

export const SILENT_LOGGER: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

export interface LogOptions {
  readonly echo?: boolean;
  readonly verbose?: boolean;
}

/** 控制台 + `<dataDir>/logs/sidecar.log`。不打印密钥。 */
export function createLogger(dataDir: string, opts: LogOptions = {}): Logger {
  const echo = opts.echo ?? true;
  const verbose = opts.verbose ?? false;
  const append = createSidecarLogWriter(dataDir);

  const write = (level: 'INFO' | 'WARN' | 'ERROR' | 'DEBUG', msg: string): void => {
    const now = Date.now();
    const line = `${new Date(now).toISOString()} [${level}] ${msg}`;
    if (echo) {
      if (level === 'ERROR') console.error(line);
      else if (level === 'WARN') console.warn(line);
      else console.log(line);
    }
    append(line, now);
  };

  return {
    info: (msg) => write('INFO', msg),
    warn: (msg) => write('WARN', msg),
    error: (msg) => write('ERROR', msg),
    debug: (msg) => {
      if (verbose) write('DEBUG', msg);
    },
  };
}

interface RawBlob {
  readonly bytes?: Uint8Array;
  readonly mime?: string;
  readonly name?: string;
  readonly fallbackText?: string;
}

interface RawEvent {
  readonly type?: unknown;
  readonly senderKey?: unknown;
  readonly text?: unknown;
  readonly ts?: unknown;
  readonly blobs?: RawBlob[];
}

export interface RawHostOptions {
  readonly dataDir: string;
  readonly events: EventLog;
  readonly media: LocalMediaStore;
  readonly echo?: boolean;
  readonly verbose?: boolean;
  readonly onEvent?: (event: EventRecord) => void;
}

export class RawHost {
  readonly log: Logger;
  readonly events: EventLog;
  readonly media: LocalMediaStore;
  private readonly onEvent: ((event: EventRecord) => void) | null;

  constructor(opts: RawHostOptions) {
    this.events = opts.events;
    this.media = opts.media;
    this.onEvent = opts.onEvent ?? null;
    this.log = createLogger(opts.dataDir, { echo: opts.echo ?? true, verbose: opts.verbose ?? false });
  }

  async pushEvent(
    event: RawEvent,
    opts?: { readonly trigger?: TriggerMode },
    sceneMetadata?: (type: string, key: string, ts: string) => EventSceneMetadata | undefined,
  ): Promise<{ readonly blobs?: { readonly handle: string }[] }> {
    const blobs = Array.isArray(event.blobs) ? event.blobs : [];
    const refs: EventPhoto[] = [];
    for (const blob of blobs) {
      if (!blob?.bytes) continue;
      const ref = this.media.save({
        bytes: blob.bytes,
        mime: typeof blob.mime === 'string' && blob.mime ? blob.mime : 'image/png',
        name: typeof blob.name === 'string' && blob.name ? blob.name : 'photo.png',
      });
      refs.push(ref);
    }
    const type = typeof event.type === 'string' && event.type ? event.type : 'journey.unknown';
    const key = typeof event.senderKey === 'string' && event.senderKey
      ? event.senderKey
      : `${type}-${Date.now().toString(36)}`;
    const ts = typeof event.ts === 'string' ? event.ts : new Date().toISOString();
    const stored = this.events.append({
      type,
      key,
      text: typeof event.text === 'string' ? event.text : '',
      trigger: opts?.trigger === 'debounce' ? 'debounce' : 'flush',
      ts,
      ...sceneMetadata?.(type, key, ts),
      ...(refs[0] ? { photo: refs[0] } : {}),
    });
    this.onEvent?.(stored);
    return refs.length ? { blobs: refs.map((r) => ({ handle: r.handle })) } : {};
  }

  /**
   * 上游更新播报的延迟渲染入口。
   *
   * 这里没有宿主的「搭车队列」，在调用当下渲染一次并立即入正常事件日志。函数刻意用
   * rest 参数使 `length === 0`：上游的 beat/road/handoff 只在 `length > 0` 时才启用
   * 延迟路径，且它们依赖 `onEventsSettled` 清理待发节拍；本壳没有该回执，不能误开。
   * `journey.update` 的 `skipTogether` 路径不检查 length，因此仍会走到这里。
   */
  pushDeferred(...args: unknown[]): void {
    const draft = args[0] as {
      readonly type?: unknown;
      readonly senderKey?: unknown;
      readonly render?: () => unknown;
    } | undefined;
    if (!draft || typeof draft.render !== 'function') return;
    let rendered: unknown;
    try {
      rendered = draft.render();
    } catch (e) {
      this.log.warn(`上游延迟渲染事件失败：${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    const text = typeof rendered === 'string'
      ? rendered
      : (rendered && typeof rendered === 'object' && typeof (rendered as { text?: unknown }).text === 'string'
        ? (rendered as { text: string }).text
        : '');
    if (!text) return;
    const opts = args[1] as { readonly trigger?: TriggerMode } | undefined;
    void this.pushEvent(
      { type: draft.type, senderKey: draft.senderKey, text },
      opts,
    ).catch((e: unknown) => {
      this.log.warn(`上游延迟渲染事件入队失败：${e instanceof Error ? e.message : String(e)}`);
    });
  }
}

/**
 * 给上游 host 的 pushEvent 挂场景元数据；未实现的宿主能力如实返回 undefined。
 * 可选能力由上游自己做 `typeof === 'function'` 判断，不能伪装成 no-op。
 */
export function withHostFallback(
  host: RawHost,
  sceneMetadata?: (type: string, key: string, ts: string) => EventSceneMetadata | undefined,
): RawHost {
  return new Proxy(host, {
    get(target, prop, receiver) {
      if (prop === 'pushEvent' && sceneMetadata) {
        return (event: RawEvent, opts?: { readonly trigger?: TriggerMode }) => target.pushEvent(event, opts, sceneMetadata);
      }
      if (prop in target) return Reflect.get(target, prop, receiver);
      return undefined;
    },
  });
}
