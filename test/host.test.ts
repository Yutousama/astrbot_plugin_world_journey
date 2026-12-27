import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EventLog } from '../adapter/events.ts';
import { LocalMediaStore } from '../adapter/media.ts';
import { RawHost, withHostFallback } from '../adapter/host.ts';
import { PhotoEventTracker } from '../adapter/photo-events.ts';
import { tempDir } from './helpers.ts';

const PNG = new Uint8Array(Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
));

test('媒体按内容去重，句柄就是文件名', () => {
  const dir = tempDir();
  const media = new LocalMediaStore(dir);
  const a = media.save({ bytes: PNG, mime: 'image/png', name: 'a.png' });
  const b = media.save({ bytes: PNG, mime: 'image/png', name: 'b.png' });
  assert.equal(a.handle, b.handle);
  assert.match(a.file, /^[0-9a-f]{16}\.png$/);
  assert.deepEqual([...media.read(a.file)!], [...PNG]);
  assert.equal(media.mimeOf(a.file), 'image/png');
  assert.equal(media.pathOf('..'), null);
  assert.equal(media.pathOf('../state.json'), null);
});

test('RawHost.pushEvent 把 blob 落盘并规范化事件', async () => {
  const dir = tempDir();
  const events = new EventLog(dir);
  const media = new LocalMediaStore(dir);
  const host = new RawHost({ dataDir: dir, events, media, echo: false });
  const result = await host.pushEvent({
    type: 'journey.photo',
    senderKey: 'photo-1',
    text: '她拍了张照片。',
    ts: '2026-05-01T00:00:00.000Z',
    blobs: [{ bytes: PNG, mime: 'image/png', name: 'x.png' }],
  }, { trigger: 'debounce' });
  assert.equal(result.blobs?.[0]?.handle, 'b2bbe763c7e1828c.png');
  const stored = events.recent(1)[0];
  assert.ok(stored);
  assert.equal(stored.type, 'journey.photo');
  assert.equal(stored.key, 'photo-1');
  assert.equal(stored.trigger, 'debounce');
  assert.equal(stored.photo?.file, 'b2bbe763c7e1828c.png');
  assert.ok(existsSync(join(dir, 'media', 'b2bbe763c7e1828c.png')));
  assert.ok(readFileSync(join(dir, 'events.jsonl'), 'utf8').includes('journey.photo'));
});

test('host 未实现的可选能力返回 undefined，不再伪装成 no-op 函数', () => {
  const dir = tempDir();
  const host = new RawHost({
    dataDir: dir,
    events: new EventLog(dir),
    media: new LocalMediaStore(dir),
    echo: false,
  });
  const proxied = withHostFallback(host) as unknown as Record<string, unknown>;
  assert.equal(typeof proxied.log, 'object');
  assert.equal(typeof proxied.pushEvent, 'function');
  assert.equal(proxied.someNewUpstreamMethod, undefined);
  assert.equal(proxied.withdrawPending, undefined);
  assert.equal(typeof proxied.pushDeferred, 'function');
  // 有意为 0：只接 journey.update 的 skipTogether 路径，不启用 beat/road 的延迟队列。
  assert.equal((proxied.pushDeferred as (...args: unknown[]) => void).length, 0);
});

test('RawHost.pushDeferred 立即渲染一次并只入有文本的事件', async () => {
  const dir = tempDir();
  const events = new EventLog(dir);
  const host = new RawHost({
    dataDir: dir,
    events,
    media: new LocalMediaStore(dir),
    echo: false,
  });
  const proxied = withHostFallback(host);
  let renders = 0;
  proxied.pushDeferred({
    type: 'journey.update',
    senderKey: 'update-1',
    render: () => {
      renders += 1;
      return { text: '发现新版本。' };
    },
  }, { trigger: 'flush' });
  proxied.pushDeferred({
    type: 'journey.update',
    senderKey: 'update-empty',
    render: () => null,
  }, { trigger: 'flush' });
  proxied.pushDeferred({
    type: 'journey.update',
    senderKey: 'update-throws',
    render: () => {
      throw new Error('render boom');
    },
  }, { trigger: 'flush' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(renders, 1);
  const stored = events.recent(5);
  assert.equal(stored.length, 1);
  assert.equal(stored[0]?.type, 'journey.update');
  assert.equal(stored[0]?.key, 'update-1');
  assert.equal(stored[0]?.text, '发现新版本。');
  assert.equal(stored[0]?.trigger, 'flush');
});

test('路程节点只关联本次捕获，失败和异步并发不会污染在途状态', async () => {
  const tracker = new PhotoEventTracker();
  const date = '2026-05-01';
  const ts = `${date}T00:00:00.000Z`;
  const city = { id: 'dali' };
  const noOffer = () => '';
  const world = {
    autoPhotoOfferLine: (_city: typeof city, _hour: number, _date: string, _spot: string, _weather: null, _road: boolean) => noOffer(),
    async push(type: string, key: string) { return tracker.metadata(type, key, ts); },
    async maybePhoto(_city: typeof city, _hour: number, _date: string, _spot: string, _weather: null, _replace: boolean, _road: boolean) {
      return await Promise.resolve(tracker.metadata('journey.photo', 'photo-road', ts));
    },
    async roadBeats(key: string, after: () => Promise<unknown>) {
      this.autoPhotoOfferLine(city, 8, date, '', null, true);
      const report = await this.push('journey.road', key);
      return { report, photo: await after() };
    },
  };
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const original = world.maybePhoto;
  world.maybePhoto = async function (...args: Parameters<typeof original>) {
    if (!args[5] && args[0] === city) {
      await pending;
      throw new Error('受控失败');
    }
    return original.apply(this, args);
  };
  tracker.observe(world);
  const road = world.roadBeats('road-first|p50', () => world.maybePhoto(city, 8, date, '', null, false, true));
  await Promise.resolve();
  const [activeKey] = tracker.automaticPhotoSceneKeys;
  assert.match(activeKey, /road-first/);
  const unrelated = await world.roadBeats('road-second|p50', () => world.maybePhoto(city, 8, date, '', null, true, true));
  assert.notEqual(unrelated.report?.sceneKey, activeKey);
  assert.deepEqual(unrelated.photo, { photoOrigin: 'manual' });
  assert.deepEqual(tracker.automaticPhotoSceneKeys, [activeKey]);
  release();
  await assert.rejects(road, /受控失败/);
  assert.deepEqual(tracker.automaticPhotoSceneKeys, []);
});
