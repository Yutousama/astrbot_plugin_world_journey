import { AsyncLocalStorage } from 'node:async_hooks';
import type { EventRecord, PhotoOrigin } from './events.ts';

export type EventSceneMetadata = Pick<EventRecord, 'sceneKey' | 'sceneTs' | 'photoOrigin'>;

type RawMethod = (this: object, ...args: unknown[]) => unknown;
type ReportKind = 'journey.beat' | 'journey.road';

interface SceneCoordinates {
  readonly cityId: string;
  readonly dateKey: string;
  readonly spot: string;
  readonly onRoad: boolean;
}

interface ReportScope {
  readonly type: ReportKind;
  offer?: SceneCoordinates;
  publication?: { readonly sceneKey: string; readonly offer: SceneCoordinates; sceneTs?: string };
}

interface EventScope {
  readonly type: string;
  readonly key?: string;
  readonly metadata: (ts: string) => EventSceneMetadata;
}

function coordinates(args: unknown[], onRoad: unknown): SceneCoordinates | undefined {
  const [city, , dateKey, spot] = args;
  const cityId = (city as { id?: unknown } | null)?.id;
  if (typeof cityId !== 'string' || !cityId || typeof dateKey !== 'string'
    || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || typeof spot !== 'string') return undefined;
  return { cityId, dateKey, spot, onRoad: onRoad === true };
}

function sameCoordinates(a: SceneCoordinates, b: SceneCoordinates): boolean {
  return a.cityId === b.cityId && a.dateKey === b.dateKey && a.spot === b.spot && a.onRoad === b.onRoad;
}

/**
 * 只观察上游实例，不替换上游计划、拍照或投递。
 * 2.15.8 在活动/长途中段先以结构化参数调用 autoPhotoOfferLine，再 push 汇报，
 * 最后以同一组坐标调用 maybePhoto（若开启后台出图）。展示文案、快照、当前时间都不是身份来源。
 * 旧上游或不完整调用缺少坐标时，让事件照旧走，不猜一整个城市是同一场景。
 */
export class PhotoEventTracker {
  private readonly reports = new AsyncLocalStorage<ReportScope>();
  private readonly outgoing = new AsyncLocalStorage<EventScope>();
  private readonly inFlight = new Set<{ readonly sceneKey: string }>();

  get automaticPhotoSceneKeys(): string[] {
    return [...new Set([...this.inFlight].map(({ sceneKey }) => sceneKey))];
  }

  metadata(type: string, key: string, ts: string): EventSceneMetadata | undefined {
    const scope = this.outgoing.getStore();
    if (scope?.type !== type || (scope.key !== undefined && scope.key !== key)) return undefined;
    return scope.metadata(ts);
  }

  observe(world: object): void {
    const target = world as Record<string, unknown>;
    const wrap = (name: string, intercept: (original: RawMethod, receiver: object, args: unknown[]) => unknown) => {
      const original = target[name];
      if (typeof original !== 'function') return;
      target[name] = function (this: object, ...args: unknown[]): unknown {
        return intercept(original as RawMethod, this, args);
      };
    };

    const report = (method: string, type: ReportKind) => {
      wrap(method, (original, receiver, args) => (
        this.reports.run({ type }, () => original.apply(receiver, args))
      ));
    };
    report('advanceBeats', 'journey.beat');
    report('roadBeats', 'journey.road');

    wrap('autoPhotoOfferLine', (original, receiver, args) => {
      const scope = this.reports.getStore();
      // push 内的 deferredRender 可以再次询问（甚至时间已经变化），不覆盖首次取景参数。
      if (scope && !scope.offer) {
        const offer = coordinates(args, args[5]);
        if (offer && offer.onRoad === (scope.type === 'journey.road')) scope.offer = offer;
      }
      return original.apply(receiver, args);
    });

    wrap('push', (original, receiver, args) => {
      const [type, key] = args;
      const scope = this.reports.getStore();
      const offer = scope?.offer;
      if (!scope || !offer || scope.publication || type !== scope.type || typeof key !== 'string') {
        return original.apply(receiver, args);
      }
      if (type === 'journey.beat' && !/^beat-\d{4}-\d{2}-\d{2}-activity-\d+(?:\.\d+)?$/.test(key)) {
        return original.apply(receiver, args);
      }
      if (type === 'journey.road' && !/^road-.+\|p\d+$/.test(key)) return original.apply(receiver, args);
      // 上游 senderKey 区分具体的活动时段/路程节点；城、上游日期及景点另外保留以免混同。
      const sceneKey = JSON.stringify([type, key, offer.cityId, offer.dateKey, offer.spot]);
      const publication: NonNullable<ReportScope['publication']> = { sceneKey, offer };
      scope.publication = publication;
      return this.outgoing.run({
        type: scope.type, key,
        metadata: (ts) => {
          publication.sceneTs ??= ts;
          return { sceneKey, sceneTs: publication.sceneTs };
        },
      }, () => original.apply(receiver, args));
    });

    wrap('maybePhoto', async (original, receiver, args) => {
      const replace = args[5];
      // raw 手动路径（工具、补拍、重拍及模块拍照）都明确传 true；自动路径传 false 或用缺省值。
      const photoOrigin: PhotoOrigin = replace === true ? 'manual' : 'automatic';
      const context = this.reports.getStore()?.publication;
      const capture = coordinates(args, args[6]);
      const match = photoOrigin === 'automatic' && context?.sceneTs && capture && sameCoordinates(context.offer, capture)
        ? { sceneKey: context.sceneKey, sceneTs: context.sceneTs } : undefined;
      const active = match ? { sceneKey: match.sceneKey } : undefined;
      if (active) this.inFlight.add(active);
      try {
        return await this.outgoing.run({ type: 'journey.photo', metadata: () => ({ photoOrigin, ...match }) }, () => original.apply(receiver, args));
      } finally {
        if (active) this.inFlight.delete(active);
      }
    });
  }
}
