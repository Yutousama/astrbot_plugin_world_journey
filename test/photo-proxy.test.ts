import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { installPhotoProxy, type PhotoProxyOptions } from '../adapter/selfie.ts';
import type { CompanionPhotoContext } from '../adapter/companion-photo.ts';
import { RawBridge } from '../adapter/bridge.ts';
import { startServer } from '../adapter/server.ts';
import { tempDir } from './helpers.ts';

// 1x1 PNG，够让文件头 sniff 出 image/png。
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function jsonText(value: unknown): string {
  return JSON.stringify(value);
}

test('第一个模型报错就换下一个，成功时把第二个模型的图交回上游', async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: string };
      seen.push(body.model ?? '');
      if (body.model === 'first-model') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(jsonText({ error: { message: 'model not found' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(jsonText({ data: [{ b64_json: PNG_B64 }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const proxy = installPhotoProxy(
    { models: ['first-model', 'second-model'], selfie: null },
    { info: () => {}, warn: () => {} },
  );
  try {
    const res = await fetch(`http://127.0.0.1:${address.port}/v1/images/generations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: jsonText({ model: 'first-model', prompt: '一张真实旅行照片：大理。' }),
    });
    assert.equal(res.status, 200);
    const payload = await res.json() as { data: Array<{ b64_json?: string }> };
    assert.equal(payload.data[0]?.b64_json, PNG_B64);
    assert.deepEqual(seen, ['first-model', 'second-model']);
  } finally {
    proxy.uninstall();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('所有模型都失败才把错误交回上游，错误里带每个模型的原因', async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: string };
      seen.push(body.model ?? '');
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(jsonText({ error: { message: `no such model: ${body.model}` } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const proxy = installPhotoProxy(
    { models: ['m1', 'm2'], selfie: null },
    { info: () => {}, warn: () => {} },
  );
  try {
    const res = await fetch(`http://127.0.0.1:${address.port}/v1/images/generations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: jsonText({ model: 'm1', prompt: '一张真实旅行照片：大理。' }),
    });
    assert.equal(res.status, 502);
    const payload = await res.json() as { error?: { message?: string } };
    assert.match(payload.error?.message ?? '', /所有生图模型都失败了/);
    assert.match(payload.error?.message ?? '', /m1/);
    assert.match(payload.error?.message ?? '', /m2/);
    assert.deepEqual(seen, ['m1', 'm2']);
  } finally {
    proxy.uninstall();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('尺寸/字段不兼容的 400 不换模型，原样交给上游自己的重试阶梯', async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: string };
      seen.push(body.model ?? '');
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(jsonText({ error: { message: 'invalid size: 1024x1024' } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const proxy = installPhotoProxy(
    { models: ['m1', 'm2'], selfie: null },
    { info: () => {}, warn: () => {} },
  );
  try {
    const res = await fetch(`http://127.0.0.1:${address.port}/v1/images/generations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: jsonText({ model: 'm1', prompt: '一张真实旅行照片：大理。' }),
    });
    assert.equal(res.status, 400);
    assert.deepEqual(seen, ['m1']);
  } finally {
    proxy.uninstall();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('没配模型列表（或只有一个）时完全不拦截', async () => {
  const before = globalThis.fetch;
  for (const models of [[], ['only-model']]) {
    const proxy = installPhotoProxy({ models, selfie: null }, { info: () => {}, warn: () => {} });
    try {
      assert.equal(globalThis.fetch, before);
    } finally {
      proxy.uninstall();
    }
  }
});

test('空镜套模板：没配降级列表也改写提示词，画风真的进去', async () => {
  const seen: Array<{ model?: string; prompt?: string }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: string; prompt?: string });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(jsonText({ data: [{ b64_json: PNG_B64 }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const proxy = installPhotoProxy({
    models: [],
    selfie: null,
    scene: { enabled: true, promptTemplate: '画风：{style}\n{scene}\n时间：{time}（{clock}）。', style: '动漫画风' },
    clock: async () => '09:30',
  }, { info: () => {}, warn: () => {} });
  try {
    const res = await fetch(`http://127.0.0.1:${address.port}/v1/images/generations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: jsonText({ model: 'only-model', prompt: '动漫画风：大理，上午的明亮日光。画面里没有人物。' }),
    });
    assert.equal(res.status, 200);
    assert.equal(seen.length, 1);
    // 模型还是上游选的那个，只有提示词被模板接管。
    assert.equal(seen[0]!.model, 'only-model');
    assert.match(seen[0]!.prompt!, /画风：动漫画风/);
    assert.match(seen[0]!.prompt!, /时间：上午（09:30）/);
    assert.match(seen[0]!.prompt!, /大理/);
    // 画风不重复：模板里说过一次，背景里不该再有。
    assert.equal(seen[0]!.prompt!.match(/动漫画风/g)?.length, 1);
  } finally {
    proxy.uninstall();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('空镜套模板关掉时完全不接管，上游原话直发', async () => {
  const before = globalThis.fetch;
  const proxy = installPhotoProxy({
    models: [],
    selfie: null,
    scene: { enabled: false, promptTemplate: '画风：{style}', style: '动漫画风' },
  }, { info: () => {}, warn: () => {} });
  try {
    assert.equal(globalThis.fetch, before);
  } finally {
    proxy.uninstall();
  }
});

test('RawBridge 空镜保留上游提示词，不受旧模板和开关影响', async () => {
  for (const forScene of [true, false]) {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { prompt?: string };
        seen.push(body.prompt ?? '');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(jsonText({ data: [{ b64_json: PNG_B64 }] }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const dir = tempDir();
    const configPath = join(dir, 'engine-config.json');
    writeFileSync(configPath, jsonText({
      engine: {
        homeCity: '长沙',
        imageApi: `http://127.0.0.1:${address.port}/v1`,
        imageKey: 'test-key',
        imageModel: 'mock-model',
        imageStyle: '动漫画风',
        imagePromptForScene: forScene,
        imagePromptSceneTemplate: '旧空镜模板：{scene}',
      },
      wrapper: { offline: false },
    }), 'utf8');
    const bridge = new RawBridge({ dataDir: dir, configPath, now: () => new Date('2026-05-01T00:00:00.000Z') });
    try {
      await bridge.start();
      const ui = bridge.rawWorld.webUi() as unknown as {
        invoke: (panel: string, method: string, args: unknown[]) => Promise<unknown>;
      };
      const result = await ui.invoke('album', 'shoot', []) as { ok?: boolean; reason?: string };
      assert.equal(result.ok, true, result.reason);
      assert.equal(seen.length, 1);
      assert.doesNotMatch(seen[0]!, /旧空镜模板|时间：/);
      assert.match(seen[0]!, /^动漫画风：/);
    } finally {
      await bridge.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});

test('兼容开关：重放时代理真的不发 response_format 和 size', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(jsonText({ data: [{ b64_json: PNG_B64 }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const proxy = installPhotoProxy({
    models: [],
    selfie: null,
    scene: { enabled: true, promptTemplate: '画风：{style}\n{scene}', style: '' },
    compat: { noResponseFormat: true, noSize: true },
  }, { info: () => {}, warn: () => {} });
  try {
    const res = await fetch(`http://127.0.0.1:${address.port}/v1/images/generations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: jsonText({
        model: 'only-model',
        prompt: '一张真实旅行照片：大理。',
        size: '1024x1024',
        response_format: 'b64_json',
        watermark: false,
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(seen.length, 1);
    assert.equal('size' in seen[0]!, false);
    assert.equal('response_format' in seen[0]!, false);
    // 其余字段原样保留：兼容开关只删这两个。
    assert.equal(seen[0]!.model, 'only-model');
    assert.equal(seen[0]!.watermark, false);
  } finally {
    proxy.uninstall();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('只开兼容开关、没自拍没模板没模型列表时也要拦下来删字段', async () => {
  const before = globalThis.fetch;
  const proxy = installPhotoProxy(
    { models: [], selfie: null, compat: { noSize: true } },
    { info: () => {}, warn: () => {} },
  );
  try {
    assert.notEqual(globalThis.fetch, before);
  } finally {
    proxy.uninstall();
    assert.equal(globalThis.fetch, before);
  }
});

test('RawBridge 从 imageModels 读列表，上游 album.shoot 真的自动降级', async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: string };
      seen.push(body.model ?? '');
      if (body.model === 'bad-model') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(jsonText({ error: { message: 'model offline' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(jsonText({ data: [{ b64_json: PNG_B64 }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const dir = tempDir();
  const configPath = join(dir, 'engine-config.json');
  writeFileSync(configPath, jsonText({
    engine: {
      imageApi: `http://127.0.0.1:${address.port}/v1`,
      imageKey: 'test-key',
      imageModel: 'bad-model',
      imageModels: ['bad-model', 'good-model'],
    },
    wrapper: { offline: false },
  }), 'utf8');
  const bridge = new RawBridge({ dataDir: dir, configPath, now: () => new Date('2026-05-01T00:00:00.000Z') });
  try {
    await bridge.start();
    const ui = bridge.rawWorld.webUi() as unknown as {
      invoke: (panel: string, method: string, args: unknown[]) => Promise<unknown>;
    };
    const result = await ui.invoke('album', 'shoot', []) as { ok?: boolean; reason?: string };
    assert.equal(result.ok, true, result.reason);
    assert.deepEqual(seen, ['bad-model', 'good-model']);
    const photo = bridge.events.recent().find((event) => event.type === 'journey.photo');
    assert.equal(photo?.photoOrigin, 'manual');
    assert.equal(photo?.sceneKey, undefined);
    assert.deepEqual(bridge.automaticPhotoSceneKeys, []);
  } finally {
    await bridge.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('上游景点活动与自动照同键，HTTP 仅在自动照生成期间报告该键', async () => {
  let markRequest!: () => void;
  let release!: () => void;
  const requested = new Promise<void>((resolve) => { markRequest = resolve; });
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const imageServer = createServer(async (req, res) => {
    for await (const _ of req) { /* 读完图像请求 */ }
    markRequest();
    await hold;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(jsonText({ data: [{ b64_json: PNG_B64 }] }));
  });
  await new Promise<void>((resolve) => imageServer.listen(0, '127.0.0.1', resolve));
  const address = imageServer.address();
  assert.ok(address && typeof address === 'object');
  const dir = tempDir();
  const configPath = join(dir, 'engine-config.json');
  writeFileSync(configPath, jsonText({ engine: {
    imageApi: `http://127.0.0.1:${address.port}/v1`, imageKey: 'test-key', imageModel: 'test-model', imageDirector: 'template',
  } }), 'utf8');
  const now = new Date('2026-05-01T01:30:00.000Z');
  const bridge = new RawBridge({ dataDir: dir, configPath, now: () => now });
  let sidecar: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    await bridge.start();
    sidecar = await startServer({ bridge, token: 'test', port: 0, announce: false });
    const getEvents = async () => {
      const response = await fetch(`http://127.0.0.1:${sidecar?.port}/api/events`, { headers: { authorization: 'Bearer test' } });
      return await response.json() as { events: ReturnType<typeof bridge.events.recent>; automaticPhotoSceneKeys: string[] };
    };
    const world = bridge.rawWorld as unknown as {
      st: Record<string, unknown>;
      plan: Record<string, unknown>;
      advanceBeats: (when: Date, city: Record<string, unknown>, hour: number, dateKey: string) => Promise<void>;
    };
    const { cityById } = await import(pathToFileURL(join(bridge.rawDir, 'src', 'geo', 'cities.ts')).href) as {
      cityById: (id: string) => Record<string, unknown> | null;
    };
    const city = cityById('lanzhou');
    assert.ok(city);
    world.st = { ...world.st, phase: 'staying', hereId: city.id, lastBeatKey: '' };
    world.plan = { dateKey: '2026-05-01', beats: [{ kind: 'activity', at: 9.5, what: '正文与景点名称完全不同', spot: '测试景点' }], weather: null };
    await world.advanceBeats(now, city, 9.5, '2026-05-01');
    assert.equal(await Promise.race([requested.then(() => 'started'), delay(5000, 'timeout', { ref: false })]), 'started');
    const pending = await getEvents();
    const report = pending.events.find((event) => event.type === 'journey.beat');
    assert.ok(report?.sceneKey);
    assert.match(report.sceneKey, /测试景点/);
    assert.match(report.text, /正文与景点名称完全不同/);
    assert.deepEqual(pending.automaticPhotoSceneKeys, [report.sceneKey]);
    assert.equal(pending.events.some((event) => event.type === 'journey.photo'), false);
    world.st.hereId = 'another-city';
    release!();
    let completed = await getEvents();
    for (let i = 0; completed.automaticPhotoSceneKeys.length && i < 80; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      completed = await getEvents();
    }
    const photo = completed.events.find((event) => event.type === 'journey.photo');
    assert.equal(photo?.photoOrigin, 'automatic');
    assert.equal(photo?.sceneKey, report.sceneKey);
    assert.equal(report.sceneTs, report.ts);
    assert.equal(photo?.sceneTs, report.sceneTs);
    assert.ok(photo?.photo?.file);
    assert.deepEqual(completed.automaticPhotoSceneKeys, []);
  } finally {
    release!();
    await sidecar?.close();
    await bridge.stop();
    await new Promise<void>((resolve) => imageServer.close(() => resolve()));
  }
});

const PRIMARY = `data:image/png;base64,${PNG_B64}`;
const PARTNER = 'data:image/jpeg;base64,/9j/2Q==';
const LEGACY_PROMPT = '成都河边。画面里没有人物。';
const NEUTRAL_PROMPT = '成都河边，晨光落在石阶上。';
const COMPILED_PROMPT = '雨后石桥上的倒影，低角度。日间自然光，没有文字和水印。';
const duoContext: CompanionPhotoContext = {
  cast: 'auto', companion: { name: '旅伴甲', reference: PARTNER }, collage: false,
  roleDescription: '蓝色短发，淡棕色眼睛', buildFallback: async () => NEUTRAL_PROMPT,
};
const selfieOptions: NonNullable<PhotoProxyOptions['selfie']> = {
  enabled: true, references: [PRIMARY], api: 'https://selfie.example.com/v1', key: '',
  model: 'grok-imagine-image', size: '3:4', imageField: 'image_url',
  subject: '本人', promptTemplate: '旧自拍模板：{scene}',
};

type PhotoCall = { url: string; form?: FormData; payload?: Record<string, unknown> };
async function capturePhoto(
  context: CompanionPhotoContext,
  overrides: Partial<PhotoProxyOptions> = {},
  incomingPrompt = LEGACY_PROMPT,
  respond?: (request: PhotoCall, index: number) => Response | undefined,
) {
  const calls: PhotoCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const call: PhotoCall = { url: String(input) };
    if (init?.body instanceof FormData) call.form = init.body;
    if (typeof init?.body === 'string') call.payload = JSON.parse(init.body);
    calls.push(call);
    return respond?.(call, calls.length - 1) ?? (call.url.includes('multimodal-generation')
      ? Response.json({ output: { choices: [{ message: { content: [{ image: PRIMARY }] } }] } })
      : Response.json({ data: [{ b64_json: PNG_B64 }] }));
  };
  const proxy = installPhotoProxy({
    models: [], selfie: selfieOptions, photoContext: () => context,
    scene: { enabled: true, promptTemplate: '旧空镜模板：{scene}' }, ...overrides,
  }, { info: () => {}, warn: () => {} }, fetchImpl);
  try {
    const response = await fetch('https://scene.example.com/v1/images/generations', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: jsonText({ model: 'mock-generation', prompt: incomingPrompt, user: 'upstream-field' }),
    });
    assert.equal(response.status, 200);
    const result = await response.json() as { data: Array<{ b64_json: string }> };
    assert.equal(result.data[0]?.b64_json, PNG_B64);
    return calls;
  } finally {
    proxy.uninstall();
  }
}

test('自动拍照按自拍开关和在场伙伴决定出镜，保留无文字约束', async () => {
  const original = '洱海，晴。没有人物，没有文字。构图：本人单人自拍。';
  const options = {
    useUpstreamPrompt: true, scene: null, photoContext: () => undefined,
    selfie: { ...selfieOptions, useUpstreamPrompt: true },
    automaticPhotoContext: async () => duoContext,
  };
  const [duo] = await capturePhoto(duoContext, options, original);
  assert.equal((duo?.payload?.images as unknown[]).length, 2);
  assert.match(String(duo?.payload?.prompt), /本人和旅伴甲两位/);
  assert.match(String(duo?.payload?.prompt), /没有文字/);
  assert.doesNotMatch(String(duo?.payload?.prompt), /没有人物|单人自拍/);
  const [solo] = await capturePhoto(duoContext, { ...options, automaticPhotoContext: async () => ({ ...duoContext, companion: undefined }) }, '洱海。画面里没有人物、没有文字。');
  assert.match(String(solo?.payload?.prompt), /单人自拍/);
  assert.match(String(solo?.payload?.prompt), /没有文字/);
  assert.doesNotMatch(String(solo?.payload?.prompt), /没有人物/);
  const [empty] = await capturePhoto(duoContext, { ...options, selfie: null, photoContext: () => duoContext }, original);
  assert.equal(empty?.url, 'https://scene.example.com/v1/images/generations');
  assert.match(String(empty?.payload?.prompt), /不出现人物/);
  assert.doesNotMatch(String(empty?.payload?.prompt), /旅伴甲|单人自拍/);
});

test('双人照片按 Grok、OpenAI、Qwen 形状传两个按顺序的参考，保留已编译创作提示词', async () => {
  const context = { ...duoContext, authoredPrompt: '雨后石桥上的倒影，低角度。' };
  const [grok] = await capturePhoto(context, {}, COMPILED_PROMPT);
  assert.deepEqual(grok?.payload?.images, [PRIMARY, PARTNER].map((url) => ({ url, type: 'image_url' })));
  assert.match(String(grok?.payload?.prompt), /^雨后石桥上的倒影，低角度。日间自然光，没有文字和水印。\n.*第一张参考图是本人，第二张是旅伴甲/);
  assert.equal('image' in grok!.payload!, false);
  const [openai] = await capturePhoto(context, { selfie: { ...selfieOptions, model: 'gpt-image-1' } }, COMPILED_PROMPT);
  assert.deepEqual(openai?.form?.getAll('image[]').map((img) => (img as File).type), ['image/png', 'image/jpeg']);
  assert.equal(openai?.form?.has('image'), false);
  assert.ok(String(openai?.form?.get('prompt')).startsWith(COMPILED_PROMPT));
  const [qwen] = await capturePhoto(context, { selfie: { ...selfieOptions, model: 'qwen-image-3.0-pro' } }, COMPILED_PROMPT);
  const content = (qwen?.payload?.input as { messages: Array<{ content: Array<Record<string, string>> }> }).messages[0]!.content;
  assert.deepEqual(content.slice(0, 2), [{ image: PRIMARY }, { image: PARTNER }]);
  assert.ok(content[2]?.text?.startsWith(COMPILED_PROMPT));
});

test('开启拼图时 Grok 和万相都只收单张 JPEG，万相使用严格压缩档', async () => {
  const limitsSeen: Array<{ maxSide: number; maxBytes: number }> = [];
  const composeCompanionReference: NonNullable<PhotoProxyOptions['composeCompanionReference']> = async (images, limits) => {
    assert.deepEqual(images.map((image) => Buffer.from(image).toString('base64')), [PNG_B64, '/9j/2Q==']);
    limitsSeen.push(limits);
    return new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  };
  const context = { ...duoContext, collage: true };
  const [grok] = await capturePhoto(context, { composeCompanionReference });
  assert.deepEqual(grok?.payload?.image, { url: 'data:image/jpeg;base64,/9j/2Q==', type: 'image_url' });
  assert.equal('images' in grok!.payload!, false);
  assert.match(String(grok?.payload?.prompt), /本人和旅伴甲两位.*单张参考图包含两种不同的角色外貌/);
  assert.doesNotMatch(String(grok?.payload?.prompt), /左|右/);
  const [wan] = await capturePhoto(context, { selfie: { ...selfieOptions, model: 'wan2.7-image' }, composeCompanionReference });
  const content = (wan?.payload?.input as { messages: Array<{ content: Array<Record<string, string>> }> }).messages[0]!.content;
  assert.deepEqual(content[0], { image: 'data:image/jpeg;base64,/9j/2Q==' });
  assert.equal(content.length, 2);
  assert.deepEqual(limitsSeen, [{ maxSide: 1024, maxBytes: 600_000 }, { maxSide: 512, maxBytes: 32_000 }]);
});

test('已知单图形状或拼图失败只用主参考；无主图只发生图文本并采用角色设定', async () => {
  const [relay] = await capturePhoto(duoContext, { selfie: { ...selfieOptions, shape: 'relay' } });
  assert.equal(relay?.payload?.image_url, PRIMARY);
  assert.match(String(relay?.payload?.prompt), /另一位代表旅伴甲；两位都使用本人的外貌造型。所给的单张参考图同时作为两位角色/);
  assert.doesNotMatch(String(relay?.payload?.prompt), /画面里没有人物|旧自拍模板/);
  assert.match(String(relay?.payload?.prompt), /成都河边，晨光落在石阶上/);
  assert.match(String(relay?.payload?.prompt), /没有文字、水印、边框/);
  const [grok] = await capturePhoto({ ...duoContext, collage: true }, {
    composeCompanionReference: async () => { throw new Error('helper unavailable'); },
  });
  assert.deepEqual(grok?.payload?.image, { url: PRIMARY, type: 'image_url' });
  assert.equal('images' in grok!.payload!, false);
  const refs = { ...selfieOptions, references: ['data:image/png;base64,bm90IGFuIGltYWdl'] };
  const [text] = await capturePhoto({ ...duoContext, buildFallback: undefined }, { selfie: refs });
  assert.equal(text?.url, 'https://scene.example.com/v1/images/generations');
  assert.match(String(text?.payload?.prompt), /成都河边.*\n.*没有文字.*\n.*旅伴甲.*蓝色短发/s);
  assert.doesNotMatch(String(text?.payload?.prompt), /人物|参考图|旧空镜模板/);
  assert.equal(text?.payload?.user, 'upstream-field');
});

test('仅明确拒绝双图时在模型链内额外重试一次，普通错误直接换模型', async () => {
  const models = ['grok-imagine-a', 'grok-imagine-b', 'grok-imagine-c', 'gpt-image-1'];
  const got = await capturePhoto(duoContext, { selfie: { ...selfieOptions, model: models } }, LEGACY_PROMPT,
    (req) => {
      if (req.payload?.model === models[0]) return Response.json({ error: { message: 'temporary capacity' } }, { status: 500 });
      if (req.payload?.model === models[1] && req.payload.images || req.payload?.model === models[2]) {
        return Response.json({ error: { message: 'Only one input image is supported' } }, { status: 400 });
      }
      if (req.payload?.model === models[1]) return Response.json({ error: { message: 'temporary capacity' } }, { status: 500 });
      return undefined;
    });
  assert.deepEqual(got.map(({ payload, form }) => [payload?.model ?? form?.get('model'), Boolean(payload?.images ?? form?.has('image[]'))]), [
    [models[0], true], [models[1], true], [models[1], false], [models[2], true], [models[3], true],
  ]);
});

test('单双人都解除旧衣服约束，保留明确表情，按当地夜间预报给穿衣建议', async () => {
  const prompt = '桥边露出惊讶的表情。保持五官和服装不变。';
  const portraitFacts = async () => ({ place: '苏州', clock: '21:30', weather: '白天 22℃ / 夜里 4℃', daylit: false });
  const [duo] = await capturePhoto({ ...duoContext, authoredPrompt: prompt }, { portraitFacts }, prompt);
  const [solo] = await capturePhoto({ ...duoContext, companion: undefined }, {
    portraitFacts, selfie: { ...selfieOptions, promptTemplate: '沿用参考图的衣服。{scene}' },
  }, '桥边露出惊讶的表情。');
  for (const shot of [duo, solo]) {
    const sent = String(shot?.payload?.prompt);
    assert.match(sent, /苏州.*当地 21:30/);
    assert.match(sent, /夜间预报 4℃.*保暖外套/);
    assert.match(sent, /惊讶的表情/);
    assert.doesNotMatch(sent, /沿用参考图的衣服|五官和服装不变/);
  }
  assert.match(String(duo?.payload?.prompt), /两位分别保留各自参考形象的脸型、五官、发型、发色和标志性特征/);
});

test('显式 scene 不走自拍，显式 solo 不带旅伴；已编译创作提示词绕过模板', async () => {
  const [scene] = await capturePhoto({ ...duoContext, cast: 'scene', authoredPrompt: '采光充足的石桥全景' }, {}, COMPILED_PROMPT);
  assert.equal(scene?.url, 'https://scene.example.com/v1/images/generations');
  assert.equal(scene?.payload?.prompt, `${COMPILED_PROMPT}\n出镜要求：只描绘场景，不出现人物。`);
  const [neutralScene] = await capturePhoto({ ...duoContext, cast: 'scene' }, { selfie: null, scene: null });
  assert.match(String(neutralScene?.payload?.prompt), /晨光.*\n.*\n.*只描绘场景，不出现人物/);
  const [solo] = await capturePhoto({ ...duoContext, cast: 'solo' });
  assert.match(String(solo?.payload?.prompt), /旧自拍模板.*\n.*只描绘本人一位角色/s);
  assert.doesNotMatch(String(solo?.payload?.prompt), /旅伴甲|画面里没有人物/);
  assert.equal('images' in solo!.payload!, false);
  const [authoredSolo] = await capturePhoto({ ...duoContext, cast: 'solo', authoredPrompt: '采光充足的石桥全景' }, {}, COMPILED_PROMPT);
  assert.ok(String(authoredSolo?.payload?.prompt).startsWith(`${COMPILED_PROMPT}\n出镜要求：只描绘本人一位角色，不出现其他人。`));
  assert.match(String(authoredSolo?.payload?.prompt), /保留参考形象的脸型、五官、发型、发色/);
  assert.doesNotMatch(String(scene?.payload?.prompt), /服装按|表情按/);
});
