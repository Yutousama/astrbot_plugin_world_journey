import { test } from 'node:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { companionFromState, composeCompanionReference } from '../adapter/companion-photo.ts';
import assert from 'node:assert/strict';
import { DEFAULT_BOT_NAME, RawBridge, normalizeBotName } from '../adapter/bridge.ts';
import { makeBridge, tempDir, T0 } from './helpers.ts';

test('sidecar 可从本地 Python 拼图助手取回单张 JPEG', async (t) => {
  const python = process.env.JOURNEY_COLLAGE_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');
  if (spawnSync(python, ['-c', 'import PIL'], { windowsHide: true }).status !== 0) {
    t.skip('未安装 Python 或 Pillow；拼图单测由插件 Python 环境运行');
    return;
  }
  const pythonBefore = process.env.JOURNEY_COLLAGE_PYTHON;
  const scriptBefore = process.env.JOURNEY_COLLAGE_SCRIPT;
  process.env.JOURNEY_COLLAGE_PYTHON = python;
  process.env.JOURNEY_COLLAGE_SCRIPT = join(process.cwd(), 'plugin', 'astrbot_plugin_world_journey', 'collage.py');
  try {
    const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const jpeg = Buffer.from(await composeCompanionReference([pixel, pixel], { maxSide: 512, maxBytes: 32_000 }));
    assert.equal(jpeg.readUInt16BE(0), 0xffd8);
    assert.equal(jpeg.readUInt16BE(jpeg.length - 2), 0xffd9);
    assert.ok(jpeg.length <= 32_000);
  } finally {
    if (pythonBefore === undefined) delete process.env.JOURNEY_COLLAGE_PYTHON;
    else process.env.JOURNEY_COLLAGE_PYTHON = pythonBefore;
    if (scriptBefore === undefined) delete process.env.JOURNEY_COLLAGE_SCRIPT;
    else process.env.JOURNEY_COLLAGE_SCRIPT = scriptBefore;
  }
});

test('只从已会合的结构化记录取在场同伴，同一次同行选图稳定', () => {
  const pledge = { cityId: 'lanzhou', inviteId: 'trip', acceptedAt: '2026-04-30T00:00:00Z', arrivedAt: '2026-05-01T00:00:00Z', withPet: '旧名单', withPets: ['', '咕噜鱼', '七秒'] };
  const state = { pledge, pets: { 七秒: { warmth: 300 } } };
  const chosen = companionFromState(state, 'lanzhou', ['a', 'b', 'c']);
  assert.equal(chosen?.name, '咕噜鱼');
  assert.ok(chosen?.reference);
  assert.deepEqual(companionFromState(state, 'lanzhou', ['c', 'a', 'a', 'b']), chosen);
  assert.equal(companionFromState(state, 'other', ['a']), undefined);
  assert.equal(companionFromState({ ...state, pledge: { ...pledge, arrivedAt: null } }, 'lanzhou', ['a']), undefined);
  assert.equal(companionFromState({ pets: state.pets }, 'lanzhou', ['a']), undefined);
  assert.deepEqual(companionFromState({ pledge: { ...pledge, withPets: undefined } }, 'lanzhou', []), { name: '旧名单' });
});

test('LLM 拍照单独提供取景字段和同行上下文，其余调用保留原参数', async () => {
  const dir = tempDir();
  const bridge = makeBridge(dir);
  await bridge.start();
  try {
    const snap = await bridge.snapshot();
    const cityId = snap.place.id;
    assert.equal(typeof cityId, 'string');
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ pledge: { cityId, inviteId: 'one', arrivedAt: T0.toISOString(), withPet: '咕噜鱼' } }));
    const internals = bridge as unknown as {
      world: { tools(): unknown[] };
      photoContext: { getStore(): unknown };
    };
    const seen: { args: unknown; context: unknown }[] = [];
    internals.world.tools = () => [{ name: 'journey_photo', parameters: { properties: {} }, description: 'photo', async handler(args: unknown) {
      await Promise.resolve();
      seen.push({ args, context: internals.photoContext.getStore() });
      return { text: 'ok' };
    } }];
    assert.ok(Object.hasOwn(bridge.tools()[0]?.parameters.properties as object, 'cast'));
    const authored = '一张两位角色在旅途中微笑的照片';
    await Promise.all([
      bridge.callTool('journey_photo', { __journeyLlmPhoto: true, prompt: authored, describe: '合照' }),
      bridge.callTool('journey_photo', { __journeyLlmPhoto: true, cast: 'scene' }),
      bridge.callTool('journey_photo', { describe: '命令补拍' }),
    ]);
    assert.ok(seen.some((item) => (item.args as { describe?: string }).describe === '命令补拍' && item.context === undefined));
    assert.ok(seen.some((item) => (item.context as { cast?: string } | undefined)?.cast === 'scene' && !Object.hasOwn(item.args as object, 'cast')));
    const duo = seen.find((item) => (item.args as { describe?: string }).describe === '合照');
    assert.equal((duo?.context as { companion?: { name?: string } })?.companion?.name, '咕噜鱼');
    assert.ok((duo?.context as { legacyAuthoredPrompt?: string })?.legacyAuthoredPrompt?.startsWith(authored));
    assert.equal(Object.hasOwn(duo?.args as object, '__journeyLlmPhoto'), false);
    assert.equal(Object.hasOwn(duo?.args as object, 'prompt'), false);
  } finally {
    await bridge.stop();
  }
});

test('桥接门面：快照、工具、日记、出发、同步、照片失败原因', async () => {
  const dir = tempDir();
  const bridge = makeBridge(dir);
  await bridge.start();
  try {
    const snap = await bridge.snapshot();
    assert.equal(snap.mode, 'home');
    assert.equal(snap.place.name, '兰州');

    const now = bridge.now();
    assert.ok(now.includes('兰州'));
    assert.equal(now.includes('music_pick'), false);

    const prompt = bridge.prompt();
    assert.deepEqual(prompt.missing, []);
    assert.equal(prompt.text.includes('{{'), false);
    assert.equal(prompt.text.includes('journey.actions'), false);

    const names = bridge.tools().map((t) => t.name);
    for (const name of ['journey_now', 'journey_diary_write', 'journey_diary_read', 'journey_stats', 'journey_draw_to']) {
      assert.ok(names.includes(name), name);
    }

    const nowTool = await bridge.callTool('journey_now', {});
    assert.equal(nowTool.isError, undefined);
    assert.ok(nowTool.text.includes('兰州'));

    const draw = await bridge.callTool('journey_draw_to', { city: '成都', why: '一首歌' });
    assert.equal(draw.isError, undefined);
    assert.ok((await bridge.snapshot()).wishes.includes('成都'));

    const write = await bridge.callTool('journey_diary_write', { body: '今天在兰州走了很久。' });
    assert.equal(write.isError, undefined);
    const read = await bridge.callTool('journey_diary_read', { days: 7 });
    assert.ok(read.text.includes('今天在兰州走了很久。'));

    const depart = await bridge.depart();
    assert.equal(depart.ok, true);
    assert.ok((depart.text ?? '').includes('在路上'));
    assert.ok(bridge.events.recent(20).some((e) => e.type === 'journey.depart'));

    const sync = await bridge.sync();
    assert.equal(sync.ok, true);

    const photo = await bridge.photo();
    assert.equal(photo.ok, false);
    assert.ok((photo.reason ?? '').length > 0);

    const missingTool = await bridge.callTool('journey_nope', {});
    assert.equal(missingTool.isError, true);
  } finally {
    await bridge.stop();
  }
});

test('点头/回程桥接：没有在等批时明确拒绝；在路上能叫她回来', async () => {
  const dir = tempDir();
  const bridge = makeBridge(dir);
  await bridge.start();
  try {
    const empty = await bridge.askAnswer(true);
    assert.equal(empty.ok, false);
    assert.ok((empty.reason ?? '').includes('没有'));

    const depart = await bridge.depart();
    assert.equal(depart.ok, true);

    const back = await bridge.returnHome();
    assert.equal(back.ok, true);
    assert.ok(bridge.events.recent(30).some((e) => e.type === 'journey.depart'));
    // 上游 2.22.0 默认 returnHomeMode=ask；旧的无 mode 面板调用会边回家边留下
    // pendingReturnChoice。现在必须显式传 mode，state 里不能残留待选问答。
    const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(state.phase, 'home');
    assert.equal(state.pendingReturnChoice ?? null, null);

    // 能力实测：当前 raw 真有这些能力，health 应如实上报（壳的版本闸信这个）。
    const caps = bridge.capabilities();
    // 老三项（0.5.19 / 0.7.9 / 0.8.5）：指令 /journey_yes、/journey_back、/journey_photo 题材。
    for (const key of ['answerAsk', 'returnHome', 'photoSubject'] as const) {
      assert.equal(caps[key], true, `能力实测缺 ${key}`);
    }
    // 1.0.7 / 1.0.9：拍照的「怎么拍」与「她自己写的画面」。
    assert.equal(caps.photoFocus, true);
    assert.equal(caps.photoDescribe, true);
    // 1.x 新工具（1.0.6 / 1.0.8 / 1.0.10 / 1.6.18 / 1.8.0）+ 0.8.7 的租车。
    for (const key of ['planChange', 'hotelNight', 'spotRide', 'setSlot', 'eat', 'signpost', 'rentCar', 'rest'] as const) {
      assert.equal(caps[key], true, `能力实测缺 ${key}`);
    }
    // 1.11 起的「路上遇见的人」面板（/journey_mates 只读那一页的数据）。
    assert.equal(caps.matesPanel, true);
    assert.deepEqual(bridge.health().capabilities, caps);
  } finally {
    await bridge.stop();
  }
});

test('ComfyUI 协议下自拍套壳整体停用：reportImage 直接返回 null，不出网', async () => {
  const dir = tempDir();
  const bridge = new RawBridge({
    dataDir: dir,
    now: () => new Date(T0.getTime()),
    nowPlaying: () => null,
    echo: false,
    initialOverrides: {
      selfieEnabled: true,
      imageProtocol: 'comfyui',
      imageApi: 'http://127.0.0.1:8188',
    } as never,
  });
  await bridge.start();
  try {
    // selfieEnabled=true 但协议是 comfyui 且没单独配 selfieApi —— 自拍/汇报配图应安静跳过。
    const image = await bridge.reportImage('她在大荔看黄河');
    assert.equal(image, null);
  } finally {
    await bridge.stop();
  }
});
test('接口形状：地址是 api.x.ai 却显式配成别的形状时 warn 一句', async () => {
  const dir = tempDir();
  const warnings: string[] = [];
  const bridge = new RawBridge({
    dataDir: dir,
    log: {
      info: () => {},
      warn: (m: string) => { warnings.push(m); },
      error: () => {},
      debug: () => {},
    },
    now: () => new Date(T0.getTime()),
    nowPlaying: () => null,
    echo: false,
    initialOverrides: {
      imageApi: 'https://api.x.ai/v1',
      imageKey: 'k',
      imageModel: 'grok-imagine-image-2.0',
      // auto 会自己认成 grok（那才是对的），所以这里要构造「人配错了」的情形：
      // 地址指向 x.ai，形状却被显式钉在 openai。
      imageShape: 'openai',
    } as never,
  });
  await bridge.start();
  try {
    // 不 warn 的话用户只会看到「出一张跟她无关的照片」，而日志里一路 HTTP 200。
    // 文案按**模型名**说话（域名在中转站场景下没意义），且只在形状被钉住时才 warn。
    assert.ok(
      warnings.some((m) => m.includes('Grok') && m.includes('形状被钉死')),
      warnings.join(' | '),
    );
  } finally {
    await bridge.stop();
  }
});

test('接口形状：auto 不吵 —— 降级链混用 grok 与 gpt-image 是正常配置', async () => {
  const dir = tempDir();
  const warnings: string[] = [];
  const bridge = new RawBridge({
    dataDir: dir,
    log: {
      info: () => {},
      warn: (m: string) => { warnings.push(m); },
      error: () => {},
      debug: () => {},
    },
    now: () => new Date(T0.getTime()),
    nowPlaying: () => null,
    echo: false,
    initialOverrides: {
      // 典型配置：中转站 + 两个 gpt-image 打头、grok 兜底。
      // auto 下每个模型各认各的形状，这种混用不该在启动时挨一条「形状不对」的警告。
      imageApi: 'https://relay.example.com/v1',
      imageKey: 'k',
      imageModels: ['gpt-image-2.6-flare', 'gpt-image-2.5-flare', 'grok-imagine-image'],
      selfieEnabled: true,
    } as never,
  });
  await bridge.start();
  try {
    assert.equal(warnings.filter((m) => m.includes('Grok')).length, 0, warnings.join(' | '));
  } finally {
    await bridge.stop();
  }
});

test('接口形状 auto 认对了就不吵：api.x.ai 直接当 grok，不出 warn', async () => {
  const dir = tempDir();
  const warnings: string[] = [];
  const bridge = new RawBridge({
    dataDir: dir,
    log: {
      info: () => {},
      warn: (m: string) => { warnings.push(m); },
      error: () => {},
      debug: () => {},
    },
    now: () => new Date(T0.getTime()),
    nowPlaying: () => null,
    echo: false,
    initialOverrides: {
      imageApi: 'https://api.x.ai/v1',
      imageKey: 'k',
      imageModel: 'grok-imagine-image-2.0',
    } as never,
  });
  await bridge.start();
  try {
    assert.equal(warnings.filter((m) => m.includes('api.x.ai')).length, 0, warnings.join(' | '));
  } finally {
    await bridge.stop();
  }
});

test('碰面池里的名字：配置传进来的就是上游那个 pet；空/超长/零宽都收成可比对的形状', async () => {
  const bridge = new RawBridge({
    dataDir: tempDir(),
    botName: '玄月的小银鱼',
    now: () => new Date(T0.getTime()),
    nowPlaying: () => null,
    echo: false,
  });
  await bridge.start();
  try {
    assert.equal(bridge.botName, '玄月的小银鱼');
    // 上游每个碰面请求的 pet 都取自构造参数（raw/src/world.ts:1835）。
    const world = bridge.rawWorld as unknown as { opts: { botName: string } };
    assert.equal(world.opts.botName, '玄月的小银鱼');
    assert.equal(bridge.health().botName, '玄月的小银鱼');
  } finally {
    await bridge.stop();
  }
});

test('没配名字时用内置默认名，绝不把空串递给上游', async () => {
  const bridge = new RawBridge({
    dataDir: tempDir(),
    now: () => new Date(T0.getTime()),
    nowPlaying: () => null,
    echo: false,
  });
  assert.equal(bridge.botName, DEFAULT_BOT_NAME);
  // 上游 meet.ts 里 `!clean(opt.pet)` 直接判「没配碰面服务器」，空名等于联机静默失效。
  assert.ok(bridge.botName.trim().length > 0);
});

test('名字清洗：控制字符与零宽剔干净、连续空白压一个、截到上游的 24 字', () => {
  const zwsp = String.fromCharCode(0x200B);
  const zwj = String.fromCharCode(0x200D);
  const soft = String.fromCharCode(0x00AD);
  assert.equal(normalizeBotName(''), DEFAULT_BOT_NAME);
  assert.equal(normalizeBotName('   '), DEFAULT_BOT_NAME);
  assert.equal(normalizeBotName(undefined), DEFAULT_BOT_NAME);
  assert.equal(normalizeBotName(`  克罗艾${zwsp}的小银鱼  `), '克罗艾的小银鱼');
  assert.equal(normalizeBotName(`astr${zwj}bot`), 'astrbot');
  assert.equal(normalizeBotName(`${soft}鱼`), '鱼');
  assert.equal(normalizeBotName('a\r\nb'), 'a b');
  assert.equal(normalizeBotName('一'.repeat(40)).length, 24);
});

test('工具面屏蔽不适配的第三方引导，并拦截跨城包车', async () => {
  const bridge = makeBridge(tempDir());
  await bridge.start();
  try {
    const tools = bridge.tools();
    const go = tools.find((tool) => tool.name === 'journey_go_to');
    const mode = ((go?.parameters.properties as Record<string, { description?: string }> | undefined)?.mode);
    assert.ok(mode);
    assert.equal(mode.description?.includes('跨城包车'), false);
    for (const tool of tools) {
      const text = JSON.stringify(tool);
      assert.equal(text.includes('life_photo'), false, `${tool.name} 还在推荐 life_photo`);
      assert.equal(text.includes('Simulated Fish Life'), false, `${tool.name} 还在提 Life`);
      assert.equal(text.includes('life side'), false, `${tool.name} 还在提 life side`);
      assert.equal(text.includes('Life outfit'), false, `${tool.name} 还在提 Life outfit`);
    }
    const blocked = await bridge.callTool('journey_go_to', { city: '成都', mode: '跨城包车' });
    assert.equal(blocked.isError, true);
    assert.match(blocked.text, /鱼鱼出行/);
    assert.equal((await bridge.snapshot()).mode, 'home');
    assert.equal(bridge.capabilities().photoPrompt, true);
  } finally {
    await bridge.stop();
  }
});

test('共同行程桥接：通过上游 ownerPlan 方法增删，快照立即可见', async () => {
  const bridge = makeBridge(tempDir());
  await bridge.start();
  try {
    assert.deepEqual((await bridge.snapshot()).ownerPlans ?? [], []);
    const added = await bridge.ownerPlanAdd({ city: '成都', days: 3, spot: '看熊猫', note: '想吃火锅' });
    assert.equal(added.ok, true, added.reason);
    const rows = added.snapshot?.ownerPlans ?? [];
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.cityName, '成都');
    assert.equal(rows[0]?.days, 3);
    assert.equal(rows[0]?.spot, '看熊猫');
    assert.equal(rows[0]?.note, '想吃火锅');
    const removed = await bridge.ownerPlanRemove(rows[0]!.id);
    assert.equal(removed.ok, true, removed.reason);
    assert.deepEqual(removed.snapshot?.ownerPlans ?? [], []);
    const bad = await bridge.ownerPlanAdd({ city: '这不是一个真实城市', days: 1 });
    assert.equal(bad.ok, false);
    assert.match(String(bad.reason), /城市表/);
  } finally {
    await bridge.stop();
  }
});

/**
 * 把存档改到「停留在某座城、日程里排着住处」的状态再启动。
 * 回到出发城市却还停在 staying 是真实出现过的存档形状（于是日程还住酒店）。
 */
async function bridgeStayingAt(dir: string, cityId: string): Promise<RawBridge> {
  const first = makeBridge(dir);
  await first.start();
  await first.stop();
  const statePath = join(dir, 'state.json');
  const state = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
  const past = new Date(T0.getTime() - 86_400_000).toISOString();
  Object.assign(state, {
    phase: 'staying', hereId: cityId, homeId: 'lanzhou', tripHomeId: 'lanzhou',
    tripStartedAt: past, stayStartedAt: past, tripId: 'trip-probe',
    returning: false, tripVisited: [cityId], restingUntil: null, homeAt: null,
  });
  writeFileSync(statePath, JSON.stringify(state));
  const bridge = makeBridge(dir);
  await bridge.start();
  return bridge;
}

test('停留在「从哪儿出发」的城市：聊天注入和 journey_now 都标记为回家', async () => {
  const bridge = await bridgeStayingAt(tempDir(), 'lanzhou');
  try {
    const snap = await bridge.snapshot();
    assert.equal(snap.mode, 'staying');
    assert.equal(snap.place.name, '兰州');
    assert.ok(snap.lodging, '这个存档形状里日程还排着酒店，正好覆盖“回家了还住酒店”');

    const prompt = bridge.prompt();
    assert.deepEqual(prompt.missing, []);
    assert.ok(prompt.text.includes('【回家】'));
    assert.ok(prompt.text.includes('现在：回家｜兰州'));
    assert.ok(prompt.text.includes('今晚住：'));
    assert.ok(prompt.text.includes('先承认这是回家'));
    assert.ok(prompt.text.includes('**你的家在 兰州**'));
    assert.equal(prompt.text.includes('**身体基准在 兰州**'), false);
    assert.equal(prompt.text.includes('只是出发地'), false);
    assert.ok(prompt.text.includes('| `journey.home` | 回家了'));
    assert.equal(bridge.promptVars()['journey.status'], '回家｜兰州');
    assert.ok(bridge.now().startsWith('【回家】'));

    const nowTool = await bridge.callTool('journey_now', {});
    assert.equal(nowTool.isError, undefined);
    assert.ok(nowTool.text.startsWith('【回家】'));
    assert.ok(nowTool.text.includes('今晚住：'));
    assert.ok(nowTool.text.includes('就是「从哪儿出发」的家——兰州'));
  } finally {
    await bridge.stop();
  }
});

test('停在与「从哪儿出发」不同的城市：不标记回家，状态保持上游原文', async () => {
  const bridge = await bridgeStayingAt(tempDir(), 'chengdu');
  try {
    const snap = await bridge.snapshot();
    assert.equal(snap.mode, 'staying');
    assert.equal(snap.place.name, '成都');

    const prompt = bridge.prompt();
    assert.equal(prompt.text.includes('【回家】'), false);
    assert.equal(prompt.text.includes('【回家路上】'), false);
    assert.equal(prompt.text.includes('回家｜'), false);
    assert.equal(bridge.promptVars()['journey.status'], '在目的地｜成都');
    assert.equal(bridge.now().includes('【回家】'), false);
    // 不在家也仍然知道家在哪儿、别拿它编出生地。
    assert.ok(prompt.text.includes('**你的家在 兰州**'));
    const nowTool = await bridge.callTool('journey_now', {});
    assert.equal(nowTool.text.includes('【回家】'), false);
    assert.ok(nowTool.text.includes('成都'));
  } finally {
    await bridge.stop();
  }
});

test('正在回「从哪儿出发」的城市：在途也标记为回家路上', async () => {
  const dir = tempDir();
  const bridge = makeBridge(dir);
  await bridge.start();
  try {
    const depart = await bridge.depart();
    assert.equal(depart.ok, true);
    const traveling = await bridge.snapshot();
    assert.equal(traveling.mode, 'traveling');
    const to = (traveling.leg as { to?: string }).to ?? '';
    assert.ok(to && to !== '兰州', '先随机走到一座别的城');

    // 把「从哪儿出发」改成她正在去的那座城：此刻的目的地正是家。
    writeFileSync(join(dir, 'engine-config.json'), JSON.stringify({ engine: { homeCity: to } }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(bridge.reloadConfig(), true);

    const snap = await bridge.snapshot();
    assert.equal(snap.mode, 'traveling');
    assert.equal(snap.home, to);
    assert.equal((snap.leg as { to?: string }).to, to);
    const prompt = bridge.prompt();
    assert.ok(prompt.text.includes('【回家路上】'));
    assert.ok(prompt.text.includes('这是回家，不是去'));
    assert.ok(prompt.text.includes(`现在：回家路上｜兰州 → ${to}`));
    assert.ok(prompt.text.includes(`**你的家在 ${to}**`));
    assert.equal(prompt.text.includes('【回家】'), false);
    const nowTool = await bridge.callTool('journey_now', {});
    assert.ok(nowTool.text.startsWith('【回家路上】'));
    assert.ok(nowTool.text.includes('这是回家，不是去'));
  } finally {
    await bridge.stop();
  }
});
