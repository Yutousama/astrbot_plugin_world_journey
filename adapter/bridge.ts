/**
 * raw 桥接门面 —— 外层唯一允许调用 raw 公开方法的地方。
 *
 * raw 是**运行时动态加载**的：安装后的插件把上游源码放在 `plugin/raw/`，
 * 更新后只要重启 sidecar，不需要重新打包 adapter。因此这里不再静态 import
 * JourneyWorld，而是在 `start()` 里 `loadRaw()`。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { PortraitFacts } from './portrait-prompt.ts';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import {
  loadRaw, rawRoot,
  type JourneyConfigSection, type JourneyWorldType, type RawModule,
  type UiPhoto, type UiSnapshot,
} from './raw.ts';
import { ConfigWatcher, applyEngineConfig, loadEngineConfig, type LoadedEngineConfig } from './config.ts';
import {
  assertPromptVars, assertRawWorldShape, assertToolNames, assertWebUiShape,
  readUpstreamInfo, type RawToolDecl, type RawWebUi,
} from './contract.ts';
import { EventLog, type EventRecord } from './events.ts';
import { RawHost, SILENT_LOGGER, withHostFallback, type Logger } from './host.ts';
import { PhotoEventTracker } from './photo-events.ts';
import { LocalMediaStore } from './media.ts';
import {
  buildPrompt, detectHomecoming, markHomecomingVars, sanitizePlatformText,
  type Homecoming,
} from './prompt.ts';
import {
  describeShape, generateReportPhoto,
  installPhotoProxy, modelShapeHint,
  resolveImageShape, selfieTimeoutMs,
  type ResolvedShape, type SelfieOptions, type ShapeInput,
} from './selfie.ts';
import { buildScenePrompt, loadPhotoHelpers, type SceneConfigOptions } from './photo-prompt.ts';
import { authoredPhotoText, companionFromState, readCompanionState, record, text, type CompanionPhotoContext } from './companion-photo.ts';

export interface ToolResult {
  readonly text: string;
  readonly isError?: boolean;
}

export interface BridgeResult {
  readonly ok: boolean;
  readonly text?: string;
  readonly reason?: string;
  readonly snapshot?: UiSnapshot;
  readonly photo?: UiPhoto | null;
}

export interface RawBridgeOptions {
  readonly dataDir: string;
  readonly rawDir?: string;
  readonly configPath?: string;
  readonly promptPath?: string;
  /** 启动时覆盖 raw 默认值（模拟器/测试用）。 */
  readonly initialOverrides?: Partial<JourneyConfigSection>;
  /**
   * 她在碰面池里的名字 —— 也就是**别人看到的宠物名**。
   *
   * 上游只有这一个入口：`JourneyWorldOptions.botName`，由宿主在构造时注入
   * （Coopani 那边是 `ctx.botName`，即桌宠的名字，见 `raw/src/definition.ts:13`）。
   * 上游把它当三件事用：
   *
   * 1. 每个碰面请求里的 `pet`（`raw/src/world.ts:1835`）—— 上报位置、发邀约、接邀约
   *    （服务端把这个名字写进 `taken_pet`，发起者才知道是谁接的）、留路标、存名片；
   * 2. `nameOf()` 的同名判定（`raw/src/world.ts:2011`）—— 撞名时输出会多一句「（另一位同名的鱼）」；
   * 3. `handleInvites()` 判「这条是不是我自己发的」（`raw/src/world.ts:2202`）—— 池子里不回 uid，
   *    只能按名字比；名字一样就会把别人的邀约当成自己发的，一句都不提。
   *
   * 所以套壳必须给一个**可配置**的名字，不能再像以前那样写死 `astrbot`：
   * 那样所有 AstrBot 用户在公共池里互相撞名，上面第 2、3 条天天命中。
   * 留空回退 `DEFAULT_BOT_NAME`，绝不传空串 —— 上游 `raw/src/meet.ts` 里
   * `!clean(opt.pet)` 直接判定「没配碰面服务器」，整个联机功能静默关掉。
   */
  readonly botName?: string;
  readonly now?: () => Date;
  readonly nowPlaying?: () => { title: string; artist: string; at: number } | null;
  readonly echo?: boolean;
  readonly verbose?: boolean;
  readonly log?: Logger;
  readonly host?: RawHost;
  readonly onEvent?: (event: EventRecord) => void;
}

declare const __BRIDGE_VERSION__: string;
/** 构建时由 esbuild 注入（scripts/build-engine.mjs 读根 package.json）；tsx/测试里回退。 */
const BRIDGE_VERSION = typeof __BRIDGE_VERSION__ === 'string' ? __BRIDGE_VERSION__ : 'dev';

/** 她在碰面池里的默认名字：邀约、路标、名片上别人看到的「宠物名」就是它。 */
export const DEFAULT_BOT_NAME = 'AstrBot大肥鱼';

/** 上游对 `pet` 的截断长度（`raw/src/meet.ts`：`clean(opt.pet).slice(0, 24)`）。 */
const PET_NAME_LIMIT = 24;

/**
 * 肉眼看不见的字符：软连字符、零宽空格/连接符、word joiner、BOM。
 *
 * 上游那道 `flat()`（`raw/src/meet.ts:548`）只压 U+0000–U+001F 那一段控制字符，服务端也只清控制字符，
 * 这些全都溜得过去。而名字要参与**字符串相等**比较（`raw/src/world.ts:2213`：
 * `x.pet !== mine`），两处看着一样、实际一个带零宽一个不带，就会把自己发的邀约当成别人的、
 * 或者反过来 —— 这两种都静默，事后从日志里看不出来。所以壳层先剔一遍。
 */
const INVISIBLE = /[\u00AD\u200B-\u200F\u2060\uFEFF]/g;

/**
 * 把用户填的名字收成一份能发出去的：剔不可见字符、控制字符压成空格、
 * 连续空白压成一个、剪首尾、截到 24 字。清完是空串（只填了空格、或整串都是不可见字符）
 * 就回退默认名，理由见 `RawBridgeOptions.botName`。
 */
export function normalizeBotName(raw: string | null | undefined): string {
  const cleaned = String(raw ?? '')
    .replace(INVISIBLE, '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, PET_NAME_LIMIT);
  return cleaned || DEFAULT_BOT_NAME;
}

/** 与上游 `isCrossCityCharterWord()` 同口径：跨城包车只由鱼鱼出行接单，AstrBot 不接。 */
const CROSS_CITY_CHARTER_WORD_RE = /(?:跨城)?包车|cross[\s_-]*city[\s_-]*charter|\bcharter\b/i;

/**
 * AstrBot 没有 Life / 鱼鱼出行，工具描述里不能留下引导模型调用它们的句子。
 * 只改展示给模型的 description，不改参数名、枚举值或上游 handler。
 */
export function sanitizePlatformToolText(value: string): string {
  return value
    .replace(/; when at home and Simulated Fish Life is active, use life_photo instead/g, '')
    .replace(/ \(syncs with Life outfit\)/g, '')
    .replace(/, and restores satiety on the life side/g, '')
    .replace(/跨城包车[\/、]?/g, '')
    .replace(/cross[\s_-]*city[\s_-]*charter[\/,、]?/gi, '')
    .replace(/[ \t]{2,}/g, ' ');
}

function sanitizeSchemaForAstrBot(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeSchemaForAstrBot);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    out[key] = key === 'description' && typeof child === 'string'
      ? sanitizePlatformToolText(child)
      : sanitizeSchemaForAstrBot(child);
  }
  return out;
}

function sanitizeToolDeclForAstrBot(tool: RawToolDecl): RawToolDecl {
  return {
    ...tool,
    description: sanitizePlatformToolText(String(tool.description ?? '')),
    parameters: sanitizeSchemaForAstrBot(tool.parameters) as Record<string, unknown>,
  };
}

function readLocalNowPlaying(dataDir: string): { title: string; artist: string; at: number } | null {
  try {
    const path = join(dataDir, 'nowplaying.json');
    if (!existsSync(path)) return null;
    const raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as { title?: unknown; artist?: unknown };
    const title = typeof raw.title === 'string' ? raw.title.trim() : '';
    if (!title) return null;
    return {
      title,
      artist: typeof raw.artist === 'string' ? raw.artist.trim() : '',
      at: Date.now(),
    };
  } catch {
    return null;
  }
}

export class RawBridge {
  readonly dataDir: string;
  readonly rawDir: string;
  readonly configPath: string;
  readonly promptPath: string | undefined;
  readonly host: RawHost;
  readonly events: EventLog;
  readonly media: LocalMediaStore;
  readonly log: Logger;
  /**
   * 她在碰面池里的名字，别人看到的就是这个。
   *
   * 构造期定死：上游在 `create()` 时读一次存进 `opts.botName`，**改名要重启 sidecar**
   * （`raw/CHANGELOG.md` 里那条「改名需重启 Coopani，属设计」）。插件改配置后重启
   * sidecar 即可，不必重启 AstrBot。
   */
  readonly botName: string;
  private readonly opts: RawBridgeOptions;
  private readonly photoContext = new AsyncLocalStorage<CompanionPhotoContext>();
  private photoEvents: PhotoEventTracker | null = null;
  private raw: RawModule | null = null;
  private world: JourneyWorldType | null = null;
  private cfg: JourneyConfigSection | null = null;
  private rawDefaults: JourneyConfigSection | null = null;
  private watcher: ConfigWatcher | null = null;
  private uninstallSelfie: (() => void) | null = null;
  /** 装代理之前的 fetch；主动汇报自己发请求时用它，避免被自己的代理再拦一次。 */
  private proxyFetch: typeof fetch = globalThis.fetch;
  /**
   * 上一次汇报配图失败的原因（成功时清空）。
   *
   * 为什么留着：配图失败只发文字，用户看不见任何异常 —— 而失败的常见原因
   * （形状不对、`size` 不被接受、密钥没权限、超时）全在这句话里。
   * `/api/report-image` 把它一起回给 Python，聊天里就能带一句小提示。
   */
  lastReportImageError = '';

  constructor(opts: RawBridgeOptions) {
    this.opts = opts;
    this.dataDir = opts.dataDir;
    this.rawDir = opts.rawDir ?? rawRoot();
    this.configPath = opts.configPath ?? join(opts.dataDir, 'engine-config.json');
    this.promptPath = opts.promptPath;
    this.events = new EventLog(opts.dataDir);
    this.media = new LocalMediaStore(opts.dataDir);
    this.host = opts.host ?? new RawHost({
      dataDir: opts.dataDir,
      events: this.events,
      media: this.media,
      echo: opts.echo ?? false,
      verbose: opts.verbose ?? false,
      ...(opts.onEvent ? { onEvent: opts.onEvent } : {}),
    });
    this.log = opts.log ?? this.host.log;
    this.botName = normalizeBotName(opts.botName);
  }

  async start(): Promise<void> {
    const raw = await loadRaw(this.rawDir);
    const defaults = raw.JOURNEY_DEFAULTS();
    const loaded = loadEngineConfig(this.dataDir, this.configPath, defaults);
    if (this.opts.initialOverrides) Object.assign(loaded.cfg, this.opts.initialOverrides);
    this.raw = raw;
    this.rawDefaults = defaults;
    this.cfg = loaded.cfg;
    this.watcher = new ConfigWatcher(this.configPath, defaults);
    for (const note of loaded.notes) this.log.warn(note);

    this.log.info(`碰面池里的名字：${this.botName}`);
    this.world = new raw.JourneyWorld({
      cfg: loaded.cfg,
      dataDir: this.dataDir,
      botName: this.botName,
      ...(this.opts.now ? { now: this.opts.now } : {}),
      nowPlaying: this.opts.nowPlaying ?? (() => readLocalNowPlaying(this.dataDir)),
    });
    assertRawWorldShape(this.world);
    const photoEvents = new PhotoEventTracker();
    this.photoEvents = photoEvents;
    photoEvents.observe(this.world);
    await this.world.start(withHostFallback(this.host, (type, key, ts) => photoEvents.metadata(type, key, ts)));
    const ui = this.world.webUi() as unknown as RawWebUi;
    assertWebUiShape(ui);
    assertToolNames(this.world.tools());
    assertPromptVars(this.world.envPromptVars());
    this.installSelfie();
  }

  async stop(): Promise<void> {
    this.uninstallSelfie?.();
    this.uninstallSelfie = null;
    this.proxyFetch = globalThis.fetch;
    const world = this.world;
    this.photoEvents = null;
    this.world = null;
    this.raw = null;
    this.cfg = null;
    this.rawDefaults = null;
    this.watcher = null;
    if (world) await world.stop();
  }

  get started(): boolean {
    return this.world !== null;
  }

  /** 模拟器/诊断用。 */
  get rawWorld(): JourneyWorldType {
    if (!this.world) throw new Error('raw 还没启动');
    return this.world;
  }

  get config(): JourneyConfigSection {
    if (!this.cfg) throw new Error('raw 还没启动，配置不可用');
    return this.cfg;
  }

  get upstreamVersion(): string {
    return readUpstreamInfo(this.rawDir).version;
  }

  get bridgeVersion(): string {
    return BRIDGE_VERSION;
  }

  get lastSeq(): number {
    return this.events.lastSeq;
  }

  get eventLogId(): string {
    return this.events.eventLogId;
  }

  get automaticPhotoSceneKeys(): string[] {
    return this.photoEvents?.automaticPhotoSceneKeys ?? [];
  }

  /** 文件 mtime 变了就合并进活配置；返回是否变了。 */
  reloadConfig(): boolean {
    if (!this.watcher || !this.cfg || !this.rawDefaults) return false;
    const loaded = this.watcher.read();
    if (!loaded) return false;
    applyEngineConfig(this.cfg, loaded.cfg, this.rawDefaults);
    this.installSelfie();
    for (const note of loaded.notes) this.log.info(note);
    this.log.info('引擎配置已热重载。');
    return true;
  }

  async snapshot(): Promise<UiSnapshot> {
    const ui = this.ui;
    assertWebUiShape(ui);
    return await ui.invoke('now', 'snapshot', []) as UiSnapshot;
  }

  now(): string {
    return sanitizePlatformText(String(this.promptVars()['journey.now'] ?? ''));
  }

  promptVars(): Record<string, string> {
    return markHomecomingVars(this.w().envPromptVars(), this.homecoming());
  }

  prompt(): { text: string; missing: string[]; path: string; warnings: string[] } {
    return buildPrompt(this.promptVars(), this.promptPath ?? join(this.rawDir, 'ENV_PROMPT.md'));
  }

  /**
   * 此刻是否在回家（或正回家路上）。
   *
   * 上游状态里，她回到「从哪儿出发」那座城市时若还停在 staying（日程里住酒店），
   * `journey.status` 只会写「在目的地｜X」——模型看到住酒店就不承认这是回家。
   * 这里用上游公开的 uiSnapshot() 取此刻城市 / 家 / 在途目的地，交给提示词打标记。
   * uiSnapshot 不在了或抛错时安静退回不标记，不影响提示词本身。
   */
  private homecoming(): Homecoming | null {
    try {
      const world = this.w() as JourneyWorldType & { uiSnapshot?: () => unknown };
      if (typeof world.uiSnapshot !== 'function') return null;
      return detectHomecoming(world.uiSnapshot());
    } catch {
      return null;
    }
  }

  tools(): RawToolDecl[] {
    const tools = this.w().tools();
    const safeTools = tools.map(sanitizeToolDeclForAstrBot);
    if (text(this.cfg?.imageProtocol).toLowerCase() === 'comfyui') return safeTools;
    return safeTools.map((tool) => {
      if (tool.name !== 'journey_photo') return tool;
      const properties = record(tool.parameters.properties);
      return {
        ...tool,
        description: `${tool.description} For a requested solo portrait set cast="solo"; for a shot with no characters set cast="scene". Leave cast="auto" for a travel photo with the companion who is actually present. Write the full image prompt consistent with that cast; don't invent companions. Include the character's current mood or requested expression when known, and describe clothing suited to the actual weather rather than preserving the reference outfit. Do not prescribe a whole-image art style; the plugin applies separate styles to background and characters.`,
        parameters: {
          ...tool.parameters,
          properties: {
            prompt: { type: 'string', description: 'Optional full image prompt, at most 300 characters. Match the real place, weather and local light.' },
            ...properties,
            cast: { type: 'string', enum: ['auto', 'solo', 'scene'], description: 'auto (default): include the active travel companion when present; solo: only your character; scene: no characters.' },
          },
        },
      };
    });
  }

  async callTool(name: string, args: unknown): Promise<ToolResult> {
    return this.markHomecomingToolResult(name, await this.callToolRaw(name, args));
  }

  /** `journey_now` 也是她每回合看的「现状」；回家时与聊天注入同一口径。 */
  private markHomecomingToolResult(name: string, result: ToolResult): ToolResult {
    if (name !== 'journey_now' || result.isError || !this.homecoming()) return result;
    const marked = sanitizePlatformText(String(this.promptVars()['journey.now'] ?? ''));
    return marked ? { ...result, text: marked } : result;
  }

  private async callToolRaw(name: string, args: unknown): Promise<ToolResult> {
    const tool = this.w().tools().find((t) => t.name === name);
    if (!tool) return { text: `没有这个工具：${name}`, isError: true };
    try {
      const input = record(args);
      if (name === 'journey_go_to' && CROSS_CITY_CHARTER_WORD_RE.test(text(input.mode))) {
        return {
          text: 'AstrBot 没有安装鱼鱼出行，不能跨城包车；请改用高铁、飞机、自驾、轮船、步行等交通方式。',
          isError: true,
        };
      }
      if (name !== 'journey_photo' || input.__journeyLlmPhoto !== true) {
        if (name === 'journey_photo' && (input.view === 'sky' || input.subject === 'sky')) {
          const scene: CompanionPhotoContext = { cast: 'scene', collage: false, roleDescription: '' };
          return normalizeToolResult(await this.photoContext.run(scene, () => tool.handler?.(args)));
        }
        return normalizeToolResult(await tool.handler?.(args));
      }
      const { __journeyLlmPhoto: _origin, cast, prompt, ...upstreamArgs } = input;
      const nativePrompt = 'prompt' in record(tool.parameters.properties);
      if (text(this.cfg?.imageProtocol).toLowerCase() === 'comfyui') {
        return normalizeToolResult(await tool.handler?.(nativePrompt && prompt !== undefined ? { ...upstreamArgs, prompt } : upstreamArgs));
      }
      const authored = authoredPhotoText(prompt);
      const context = await this.makePhotoContext({ ...upstreamArgs, cast }, authored, nativePrompt);
      const forwarded = nativePrompt && authored ? { ...upstreamArgs, prompt: authored } : upstreamArgs;
      return normalizeToolResult(await this.photoContext.run(context, () => tool.handler?.(forwarded)));
    } catch (e) {
      return { text: `工具 ${name} 出错：${e instanceof Error ? e.message : String(e)}`, isError: true };
    }
  }

  private photoCompanion(state: unknown, cityId: string): CompanionPhotoContext['companion'] {
    const configured = this.cfg?.partnerReference;
    const refs = (Array.isArray(configured) ? configured : []).map(text).filter(Boolean).map((ref) => this.resolveReference(ref));
    return companionFromState(state, cityId, refs);
  }

  private async automaticPhotoContext(): Promise<CompanionPhotoContext> {
    const world = this.w() as JourneyWorldType & { photoSceneNow?: () => unknown };
    const current = record(world.photoSceneNow?.());
    const snapshot = current.ok === true ? null : await this.snapshot().catch(() => null);
    const cityId = current.ok === true ? text(record(current.city).id) : snapshot?.mode === 'traveling' ? '' : text(snapshot?.place.id);
    const state = cityId ? await readCompanionState(join(this.dataDir, 'state.json')) : null;
    const companion = this.photoCompanion(state, cityId);
    const cfg = this.cfg ?? {};
    return {
      cast: 'auto', collage: cfg.partnerReferenceCollage !== false,
      roleDescription: text(cfg.imageCast) || text(cfg.selfieSubject) || this.botName,
      ...(companion ? { companion } : {}),
    };
  }

  private async makePhotoContext(args: Record<string, unknown>, authored: string, nativePrompt: boolean): Promise<CompanionPhotoContext> {
    const cfg = this.cfg ?? {};
    const cast = args.view === 'sky' || args.subject === 'sky' || args.cast === 'scene'
      ? 'scene' : args.cast === 'solo' ? 'solo' : 'auto';
    // 复用工具决定的实际拍摄地（路上进度和时区都已处理），而不是猜快照文案。
    const world = this.w() as JourneyWorldType & { photoSceneNow?: () => unknown };
    const [state, snapshot] = await Promise.all([
      cast === 'auto' ? readCompanionState(join(this.dataDir, 'state.json')) : null,
      this.snapshot().catch(() => null),
    ]);
    const current = record(world.photoSceneNow?.());
    const city = record(current.city);
    const cityId = current.ok === true ? text(city.id) : snapshot?.mode === 'traveling' ? '' : text(snapshot?.place.id);
    const companion = cast === 'auto' ? this.photoCompanion(state, cityId) : undefined;
    const chinese = !authored ? cfg.imageLang === 'zh' : /[\u4e00-\u9fff]/.test(authored);
    const date = (text(current.dateKey) || snapshot?.dateKey || '').split('-');
    const cityName = text(city.name) || text(snapshot?.place.name);
    const weather = text(snapshot?.weather);
    const spot = text(current.spot);
    const hour = typeof current.hour === 'number' ? current.hour : NaN;
    const sun = cityName && Number.isFinite(hour)
      ? (await loadPhotoHelpers(this.rawDir).catch(() => null))?.sceneSun?.({
          city: cityName, cityId, spot, hour, month: Number(date[1]) || 1, day: Number(date[2]) || 1, weather,
        })
      : undefined;
    const light = sun && !sun.whiteNight && ['noon', 'day', 'slant'].includes(sun.phase)
      ? (chinese ? '白昼自然天光，路灯未亮' : 'natural daytime light, streetlights off') : '';
    const noText = chinese ? '没有可读文字，没有水印' : 'no readable text or watermarks';
    const joinPrompt = (parts: string[]) => parts.filter(Boolean).join(chinese ? '。' : '. ');
    const style = text(cfg.imageStyle);
    const form = text(args.describe).slice(0, 120);
    const angle = text(args.focus).slice(0, 40);
    const buildFallback = async () => joinPrompt([
      args.view === 'sky' || args.subject === 'sky'
        ? (chinese ? '抬头拍摄此刻的真实天空' : 'An upward view of the actual sky right now')
        : (chinese ? '一张旅行插画' : 'A travel illustration'),
      style.toLowerCase() === 'none' ? '' : style,
      [cityName, spot, text(snapshot?.clock), weather].filter(Boolean).join(chinese ? '，' : ', '),
      form, angle, light, noText,
    ]);
    return {
      cast, collage: cfg.partnerReferenceCollage !== false,
      roleDescription: text(cfg.imageCast) || text(cfg.selfieSubject) || this.botName,
      ...(authored ? { authoredPrompt: authored } : {}),
      ...(authored && !nativePrompt ? { legacyAuthoredPrompt: joinPrompt([authored, light, noText]) } : {}),
      buildFallback,
      ...(companion ? { companion } : {}),
    };
  }

  async depart(): Promise<BridgeResult> {
    try {
      const snapshot = await this.ui.invoke('now', 'depart', []) as UiSnapshot;
      return { ok: true, text: this.now(), snapshot };
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    }
  }

  async sync(): Promise<BridgeResult> {
    try {
      const snapshot = await this.ui.invoke('now', 'syncClock', []) as UiSnapshot;
      return { ok: true, text: this.now(), snapshot };
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * 回答「出门等点头」/「接邀约」的卡片（上游面板的两个按钮）。
   *
   * 先读快照里的 `ask`：没有在等批的事时上游会静默吞掉（`answerAsk` 直接 return），
   * 用户在聊天里得不到任何反馈 —— 这里把「她现在没在问你」变成明确的一句话。
   */
  async askAnswer(ok: boolean): Promise<BridgeResult> {
    try {
      const snap = await this.snapshot();
      const pending = snap.ask as { kind?: string; line?: string } | null | undefined;
      if (!pending) return { ok: false, reason: '她现在没有在等你点头（也许没开「出门等点头」，也许她还没问）。' };
      const snapshot = await this.ui.invoke('now', 'answerAsk', [ok]) as UiSnapshot;
      const head = pending.line ? `${pending.line}\n` : '';
      return { ok: true, text: ok ? `${head}他点了头。${this.now()}` : `${head}他答了「不好」。`, snapshot };
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * 叫她回来（上游面板「回来」按钮；`journey_return_home` 工具走的是同一条腿）。
   *
   * 上游 2.23.2 在 `returnHomeMode=ask`、又不传 mode 时，会一边写入待选问答、
   * 一边按「被叫回」立即到家，留下永远清不掉的 `pendingReturnChoice`。
   * 这里必须带明确 mode：默认 instant（「叫她回来」= 立刻回家），由 Python 命令
   * 按配置/用户选择传 travel 或 instant。
   */
  async returnHome(mode: 'travel' | 'instant' = 'instant'): Promise<BridgeResult> {
    try {
      const snapshot = await this.ui.invoke('now', 'returnHome', [mode]) as UiSnapshot;
      return { ok: true, text: this.now(), snapshot };
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    }
  }

  /** 共同行程：只能通过上游面板方法写入，不直接动 state.json。 */
  async ownerPlanAdd(input: {
    city: string; days?: number; spot?: string; note?: string; source?: 'owner' | 'both';
  }): Promise<BridgeResult> {
    try {
      const snapshot = await this.ui.invoke('now', 'ownerPlanAdd', [input]) as UiSnapshot;
      return { ok: true, text: '已加入共同行程。', snapshot };
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    }
  }

  async ownerPlanRemove(id: string): Promise<BridgeResult> {
    try {
      const snapshot = await this.ui.invoke('now', 'ownerPlanRemove', [{ id }]) as UiSnapshot;
      return { ok: true, text: '已从共同行程移除。', snapshot };
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    }
  }

  async photo(): Promise<BridgeResult> {
    try {
      const raw = await this.ui.invoke('album', 'shoot', []) as { ok?: boolean; reason?: string };
      if (raw && raw.ok === false) return { ok: false, reason: raw.reason ?? '没拍成' };
      const snapshot = await this.snapshot();
      const photo = snapshot.photos?.[0] ?? null;
      return { ok: true, text: photo ? `拍了一张：${photo.title}。` : '拍了一张。', photo, snapshot };
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    }
  }

  health(): {
    ok: true; version: string; upstreamVersion: string; eventLogId: string; lastSeq: number;
    botName: string;
    capabilities: Record<string, boolean>;
  } {
    return {
      ok: true,
      version: BRIDGE_VERSION,
      upstreamVersion: this.upstreamVersion,
      eventLogId: this.events.eventLogId,
      lastSeq: this.events.lastSeq,
      // 诊断用：碰面池里她对外叫什么。撞名（多个 AstrBot 实例同名）时先看这一行。
      botName: this.botName,
      capabilities: this.capabilities(),
    };
  }

  /** 能力实测：当前**真加载进来的 raw** 有没有这些方法/参数，如实上报给壳层。
   *
   * 壳层的指令版本闸优先信这份实测，而不是手工维护的「功能→最低版本」表 ——
   * 上游一更新这里自动跟上，忘记登记表也不会误拦（表退化为文案素材和离线兜底）。
   * world 还没起来返回空对象：壳层视作「测不到」，走版本表兜底。
   */
  capabilities(): Record<string, boolean> {
    const world = this.world as unknown as Record<string, unknown> | null;
    if (!world) return {};
    const answer: Record<string, boolean> = {};
    try {
      // answerAsk 是 world 的 private 方法（TS 层面），运行时在原型上可见，直接探。
      answer.answerAsk = typeof world.answerAsk === 'function';
      const tools = this.tools();
      const names = new Set(tools.map((t) => t.name));
      // returnHome 只是 ui.invoke 的路由字符串，不是 world 方法 —— 用同批引入的
      // journey_return_home 工具（0.5.19）作为能力面。
      answer.returnHome = names.has('journey_return_home');
      const photo = tools.find((t) => t.name === 'journey_photo');
      const props = (photo?.parameters as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
      answer.photoSubject = 'subject' in props;
      // 1.0.7 / 1.0.9：拍照的「怎么拍」(`focus`) 与「她自己写的画面」(`describe`)。
      answer.photoFocus = 'focus' in props;
      answer.photoDescribe = 'describe' in props;
      answer.photoPrompt = 'prompt' in props;
      // 1.x 的新工具：指令侧只需要「上游有没有这个能力」这一件事，参数细节交给上游报错。
      answer.planChange = names.has('journey_plan_change');
      answer.setSlot = names.has('journey_set_slot');
      answer.eat = names.has('journey_eat');
      answer.hotelNight = names.has('journey_hotel_night');
      answer.spotRide = names.has('journey_spot_ride');
      answer.rentCar = names.has('journey_rent_car');
      answer.rest = names.has('journey_rest');
      answer.signpost = names.has('journey_signpost');
      // 1.11 起快照带「路上遇见的人」（/journey_mates 的数据来源）。按面板存在性判：
      // 面板没了，说明上游那一整页不在了，快照字段也就无从谈起。
      const ids = new Set((this.ui.panels ?? []).map((p) => p?.id).filter(Boolean));
      answer.matesPanel = ids.has('mates');
    } catch {
      // tools() 异常时按「测不到」上报，让壳层走版本表兜底。
      return {};
    }
    return answer;
  }

  defaultConfig(): JourneyConfigSection {
    if (!this.rawDefaults) throw new Error('raw 还没启动，默认配置不可用');
    return this.rawDefaults;
  }

  currentConfig(): LoadedEngineConfig {
    if (!this.cfg) throw new Error('raw 还没启动');
    return { cfg: this.cfg, offline: false, path: this.configPath, notes: [] };
  }

  get ui(): RawWebUi {
    return this.w().webUi() as unknown as RawWebUi;
  }

  /**
   * 「接口形状」的解析输入。
   *
   * 自拍和空镜要分开解析：`selfie_api` 常常指向另一家服务商（典型组合是
   * 「本地 ComfyUI 画风景 + 云端画自拍」），两者的接口地址压根不是一个。
   * 旧三件套在这里只是**透传**，怎么折成形状由 `selfie.ts` 一处决定。
   *
   * 一起带上候选模型：`auto` 时形状首先按**模型名**认（中转站一个域名后面挂着几十家模型，
   * 地址说明不了任何事）。这里给的是第一个候选，用于启动日志与配错提示；
   * 真正发请求时代理会按每一次实际用的模型再认一遍。
   */
  private shapeInput(cfg: Record<string, unknown>, api: string): ShapeInput {
    const selfieModel = stringOf(cfg.selfieModel).trim();
    return {
      shape: stringOf(cfg.imageShape),
      api,
      models: selfieModel ? [selfieModel] : this.imageModels(),
      mode: stringOf(cfg.selfieMode).toLowerCase(),
      editJson: cfg.selfieEditJson === true,
      imageField: stringOf(cfg.selfieImageField),
    };
  }

  private selfieOptions(): SelfieOptions | null {
    const cfg = this.cfg as unknown as Record<string, unknown> | null;
    if (!cfg || cfg.selfieEnabled !== true) return null;
    // ComfyUI 那条路走 workflow（POST /prompt），自拍套壳拦不到这种形状，也注入不了参考图。
    // 除非用户单独配了 selfieApi（云端生图服务），否则直接关掉 —— 别再拿 Comfy 地址
    // 打 `${api}/images/generations`：那是一次注定 404 的出网请求加一条没人看的 warn。
    if (this.comfySelfieBlocked(cfg)) return null;
    const rawRefs = Array.isArray(cfg.selfieReference)
      ? cfg.selfieReference
      : typeof cfg.selfieReference === 'string'
        ? [cfg.selfieReference]
        : [];
    const references = rawRefs
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map((ref) => this.resolveReference(ref.trim()));
    const modeRaw = stringOf(cfg.selfieMode).toLowerCase();
    const selfieModel = stringOf(cfg.selfieModel).trim();
    const api = stringOf(cfg.selfieApi) || stringOf(cfg.imageApi);
    return {
      enabled: true,
      references,
      api,
      key: stringOf(cfg.selfieKey) || stringOf(cfg.imageKey),
      // 自拍模型没单独填时，用「生图模型名」的整个列表按顺序降级。
      model: selfieModel ? [selfieModel] : this.imageModels(),
      // 新面板值 + 旧三件套一起交下去：resolveImageShape 是唯一的解析点。
      shape: stringOf(cfg.imageShape),
      mode: modeRaw,
      // 编辑接口直接发 JSON：等价于形状 `relay`（旧配置里还留着这个开关）。
      editJson: cfg.selfieEditJson === true,
      nativeUrl: stringOf(cfg.selfieNativeUrl),
      size: stringOf(cfg.selfieSize),
      imageField: stringOf(cfg.selfieImageField) || 'image_url',
      // Grok 的 quality 不进面板：默认 auto（编辑请求上就是 medium）已经够好。
      quality: stringOf(cfg.imageQuality).trim(),
      timeoutMs: selfieTimeoutMs(Number(cfg.imageTimeoutSec) || 0),
      subject: stringOf(cfg.selfieSubject) || '她本人',
      promptTemplate: '',
      useUpstreamPrompt: true,
      // 兼容开关：有些上游不认 response_format / size，带上就 400。
      noResponseFormat: cfg.imageNoResponseFormat === true,
      noSize: cfg.imageNoSize === true,
    };
  }

  /** 「出镜自拍」开了、但生图协议是 ComfyUI 且没单独配 selfieApi —— 自拍/汇报配图应整体停用。 */
  private comfySelfieBlocked(cfg: Record<string, unknown>): boolean {
    const proto = stringOf(cfg.imageProtocol).trim().toLowerCase();
    return proto === 'comfyui' && !stringOf(cfg.selfieApi).trim();
  }

  /** 用户填的「画面风格」（`image_style`）；`none` 与空串在模板渲染时才区分。 */
  private regionalStyles(): { background: string; character: string } | undefined {
    const cfg = this.cfg;
    if (!cfg || (cfg.imageBackgroundStyle === undefined && cfg.imageCharacterStyle === undefined)) return undefined;
    return {
      background: text(cfg.imageBackgroundStyle) || '真实摄影',
      character: text(cfg.imageCharacterStyle) || '动漫画风',
    };
  }

  private imageStyle(): string {
    const cfg = this.cfg as unknown as Record<string, unknown> | null;
    return cfg ? stringOf(cfg.imageStyle).trim() : '';
  }

  /**
   * 汇报配图要交给上游 `photoPrompt` 的三件配置。
   *
   * 上游自动拍照那一路传的是 `style / minimal / cast`（1.8.0 `world.ts` 的 `maybePhoto`）。
   * 后两件是 1.6/1.7 加上的：`imageMinimal` = 大模型认得这地方时砍掉城市锚点，
   * `imageCast` = 画面里出不出人。少传一件就会变成「相册按设置出图、汇报图不按设置」——
   * 和当初「画风不生效」是同一类分裂，所以这里一次给全。
   */
  private sceneConfigOptions(): SceneConfigOptions {
    const cfg = this.cfg as unknown as Record<string, unknown> | null;
    if (!cfg) return { style: '' };
    return {
      style: this.regionalStyles() ? 'none' : stringOf(cfg.imageStyle).trim(),
      minimal: cfg.imageMinimal === true,
      cast: stringOf(cfg.imageCast).trim(),
    };
  }

  /**
   * 「生图模型名」列表。上游只认一个字符串，所以列表由套壳维护：
   * Python 侧写成 `imageModels`，老的 `imageModel` 字符串也兼容。
   */
  private imageModels(): string[] {
    const cfg = this.cfg as unknown as Record<string, unknown> | null;
    if (!cfg) return [];
    return modelListOf(cfg.imageModels ?? cfg.imageModel);
  }

  private installSelfie(): void {
    this.uninstallSelfie?.();
    this.uninstallSelfie = null;
    const cfg = (this.cfg ?? {}) as unknown as Record<string, unknown>;
    const selfie = this.selfieOptions();
    const models = this.imageModels();
    if (!selfie && this.comfySelfieBlocked(cfg)) {
      this.log.info('生图协议是 ComfyUI：自拍套壳与主动汇报配图不生效（要用的话单独配 selfie_api 指向云端生图服务）。');
    }
    // 兼容开关是全局的：即使没开自拍/模板，也要拦下来把字段删掉再发。
    const compat = {
      noResponseFormat: cfg.imageNoResponseFormat === true,
      noSize: cfg.imageNoSize === true,
    };
    const compatActive = compat.noResponseFormat || compat.noSize;
    // 空镜这条路的形状（自拍可能指向另一家服务商，它自己再解析一次）。
    const sceneShapeInput = this.shapeInput(cfg, stringOf(cfg.imageApi));
    const sceneModels = models.length ? models : [''];
    const sceneMayUseGrok = sceneModels.some(
      (model) => resolveImageShape({ ...sceneShapeInput, model }).shape === 'grok',
    );
    const llmPhotoEnabled = text(cfg.imageProtocol).toLowerCase() !== 'comfyui';
    if (!llmPhotoEnabled && !selfie && models.length === 0 && !compatActive && !sceneMayUseGrok) return;
    const proxy = installPhotoProxy({
      ...(llmPhotoEnabled ? {
        photoContext: () => this.photoContext.getStore(),
        automaticPhotoContext: () => this.automaticPhotoContext(),
      } : {}),
      models,
      selfie,
      compat,
      shape: sceneShapeInput,
      quality: stringOf(cfg.imageQuality).trim(),
      clock: () => this.localClock(),
      portraitFacts: () => this.portraitFacts(),
      useUpstreamPrompt: true,
      styles: this.regionalStyles(),
      hasTextCast: () => Boolean(text(this.cfg?.imageCast)),
    }, this.log);
    this.uninstallSelfie = proxy.uninstall;
    this.proxyFetch = proxy.fetch;
    const activeShape = selfie
      ? resolveImageShape(selfie)
      : resolveImageShape({ ...sceneShapeInput, model: sceneModels[0] ?? '' });
    this.warnAboutShape(cfg, activeShape);
    if (selfie) {
      const candidates = modelListOf(selfie.model);
      const shapes = (candidates.length ? candidates : ['']).map(
        (model) => resolveImageShape({ ...selfie, model }),
      );
      /*
       * 降级链上每个模型可能用不同形状，所以这一行直接写成「模型→形状」的对照表 ——
       * 出图不对时要看的第一个东西就是它，比读代码快。
       */
      const chain = candidates.length > 1
        ? `降级链形状 ${candidates.map((model, i) => `${model}→${shapes[i]!.shape}`).join('、')}`
        : describeShape(shapes[0]!, candidates[0] ?? '');
      this.log.info(
        `自拍套壳已启用：${chain}，参考图 ${selfie.references.length} 张`
        + `${selfie.references.length ? '' : '（缺失，照片会失败）'}`,
      );
    }
    if (models.length > 1) {
      this.log.info(`生图模型降级已启用：${models.join(' → ')}`);
    }
    const styles = this.regionalStyles();
    this.log.info(`生图提示词不套旧模板：${styles ? `背景画风「${styles.background}」，人物画风「${styles.character}」` : `上游画风「${this.imageStyle() || '默认'}」`}。`);
  }

  /**
   * 形状配错了的两条提示。
   *
   * 为什么要专门 warn：Grok 这类服务端的形状错误**不一定报回来**。它可能收下整个请求、
   * 把不认识的 `image_url` 丢掉，然后 200 出一张跟参考图毫无关系的照片 —— 用户看到的是
   * 「她换了个人」，日志里看到的是 `HTTP 200`。等到那时候没人会去猜形状。
   *
   * 判据先看**模型名**（`grok-imagine-image` 这种名字比域名有说服力，中转站上尤其如此），
   * 域名只是另一个来源。
   */
  private warnAboutShape(cfg: Record<string, unknown>, shape: ResolvedShape): void {
    const api = stringOf(cfg.selfieApi) || stringOf(cfg.imageApi);
    const models = [stringOf(cfg.selfieModel), ...this.imageModels()].filter(Boolean);
    const grokModel = models.find((model) => modelShapeHint(model) === 'grok') ?? '';
    /*
     * 只在**形状被钉住**（面板显式选过，或旧 selfie_mode/selfie_edit_json 折出来的）时才 warn。
     * `auto` 下每个候选模型各认各的形状，混用是正常配置，warn 只会变成噪音 ——
     * 实例日志里就出过一次：降级链 `gpt-image → gpt-image → grok` 明明正常跑通并出了图，
     * 启动却先挨一条「形状不是 grok」的警告，看着像坏了。
     */
    const pinned = shape.source === 'panel' || shape.source === 'legacy';
    if (pinned && shape.shape !== 'grok' && (grokModel || /api\.x\.ai/i.test(api))) {
      this.log.warn(
        `${grokModel ? `生图模型名 ${grokModel} 是 Grok（xAI）` : '接口地址是 api.x.ai'}，`
        + '但形状被钉死在别的写法上：Grok 的 /images/edits 只收 application/json，'
        + '参考图必须是 image:{url} 对象，也没有 size 这个字段。'
        + '最坏的情况是它收下请求、把不认识的字段丢掉，出一张和参考图毫无关系的照片。'
        + '要钉死这一家的写法，在【高级】额外引擎配置里写 {"imageShape":"grok"}；'
        + '不钉就删掉这个键，缺省会按模型名自己认。',
      );
      return;
    }
    if (shape.shape === 'grok' && !this.comfySelfieBlocked(cfg)
      && stringOf(cfg.imageProtocol).trim().toLowerCase() !== 'comfyui'
      && (stringOf(cfg.imageWatermark).trim().toLowerCase() || 'auto') !== 'off') {
      this.log.info(
        'Grok 不在图上烧「AI生成」水印：「水印处理」保持 auto 会白白裁掉每张图底部 8%（比例也跟着变），建议设成 off。',
      );
    }
  }

  /**
   * 她所在城市的当地时间 `HH:MM`（来自 raw 的 UI 快照）。
   *
   * 自拍模板里的 `{time}` / `{clock}` 用它：不能用本机时间 —— 她可能在
   * 另一个时区，本机中午对她那边可能是深夜。取不到时返回空串，
   * 由 `describeTime()` 退回本机时间，只影响描述词，不影响生图。
   */
  private async portraitFacts(snapshot?: UiSnapshot): Promise<PortraitFacts> {
    const snap = snapshot ?? await this.snapshot();
    const world = this.w() as JourneyWorldType & { photoSceneNow?: () => unknown };
    const capture = record(world.photoSceneNow?.());
    const city = record(capture.city);
    const cityId = text(city.id) || text(snap.place.id);
    const place = text(city.name) || text(snap.place.name);
    const sameCity = cityId === text(snap.place.id);
    const clock = sameCity ? text(snap.clock) : '';
    const weather = sameCity ? text(snap.weather) : '';
    const date = (text(capture.dateKey) || snap.dateKey).split('-');
    const sun = typeof capture.hour === 'number'
      ? (await loadPhotoHelpers(this.rawDir).catch(() => null))?.sceneSun?.({ city: place, cityId, hour: capture.hour, month: Number(date[1]) || 1, day: Number(date[2]) || 1, weather })
      : undefined;
    // feeling 是体感，不是心情；无明确心情字段时由本次提示词给表情线索。
    return { place, clock, weather, daylit: sun?.daylit, mood: text(snap.mood).slice(0, 100) };
  }

  private async localClock(): Promise<string | null> {
    try {
      const snap = await this.snapshot();
      const clock = typeof snap.clock === 'string' ? snap.clock.trim() : '';
      return /^([01]\d|2[0-3]):[0-5]\d$/.test(clock) ? clock : null;
    } catch {
      return null;
    }
  }

  /**
   * 主动汇报附图：和 `/journey_photo`、自动拍照用**同一个场景描述**（上游
   * `photoPrompt()`，含用户的「画面风格」与极简/人物开关），末尾再附一行她此刻在做什么。
   * 不写上游 photo 事件、不进相册。
   *
   * 与相册共用出镜判断：关闭自拍时为空镜，开启时按实际同行状态选择单人或合照。
   *
   * 以前这里还直接拿汇报文本当提示词，`image_style` 一个字都不参与 —— 同一个人设，
   * 相册里是动漫、主动汇报里是真人照片。上游导入失败或快照缺字段时退回旧写法，
   * 汇报照发，绝不因为配图链路挂掉而丢整条消息。
   */
  async reportImage(scene?: string): Promise<Uint8Array | null> {
    const cfg = (this.cfg ?? {}) as unknown as Record<string, unknown>;
    const api = stringOf(cfg.selfieApi) || stringOf(cfg.imageApi);
    // 没配生图接口，或 ComfyUI 又没单独指云端 —— 只发文字，不空转一次出网。
    if (!api || this.comfySelfieBlocked(cfg)) return null;
    // 汇报文本只当「她此刻在做什么」，截一段就够：提示词越长，画风指令越容易被冲淡。
    const reportText = (scene ?? '').trim().slice(0, 120);
    const fallback = reportText ? `${reportText}\n\n此刻：${this.now()}` : this.now();
    let prompt = fallback;
    try {
      const base = await buildScenePrompt(await this.snapshot(), this.sceneConfigOptions());
      prompt = reportText ? `${base}\n\n她此刻：${reportText}` : base;
    } catch (e) {
      this.log.warn(`汇报配图退回旧提示词：${e instanceof Error ? e.message : String(e)}`);
    }
    try {
      const clock = await this.localClock();
      const selfie = this.selfieOptions();
      const bytes = await generateReportPhoto(prompt, {
        selfie,
        models: this.imageModels(),
        shape: this.shapeInput(cfg, api),
        compat: {
          noResponseFormat: cfg.imageNoResponseFormat === true,
          noSize: cfg.imageNoSize === true,
        },
        quality: stringOf(cfg.imageQuality).trim(),
        useUpstreamPrompt: true,
        styles: this.regionalStyles(),
        clock: async () => clock,
        portraitFacts: () => this.portraitFacts(),
        automaticPhotoContext: () => this.automaticPhotoContext(),
      }, {
        api,
        key: stringOf(cfg.selfieKey) || stringOf(cfg.imageKey),
        size: stringOf(cfg.imageSize).trim(),
        timeoutMs: selfieTimeoutMs(Number(cfg.imageTimeoutSec) || 0),
      }, this.proxyFetch, this.log);
      this.lastReportImageError = '';
      return bytes;
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      // 留着这句话：聊天里那句小提示要能说清「为什么没图」，而不是只说一句抱歉。
      this.lastReportImageError = why;
      this.log.warn(`汇报配图失败：${why}`);
      return null;
    }
  }

  private resolveReference(ref: string): string {
    if (/^(https?:|data:)/i.test(ref) || isAbsolute(ref)) return ref;
    const bases = [dirname(this.rawDir), this.dataDir, process.cwd()];
    for (const base of bases) {
      const candidate = join(base, ref);
      if (existsSync(candidate)) return candidate;
    }
    return join(dirname(this.rawDir), ref);
  }

  private w(): JourneyWorldType {
    if (!this.world) throw new Error('raw 还没启动');
    return this.world;
  }

  static silent(): Logger {
    return SILENT_LOGGER;
  }
}

function normalizeToolResult(value: unknown): ToolResult {
  if (value && typeof value === 'object') {
    const v = value as { text?: unknown; isError?: unknown };
    return {
      text: sanitizePlatformText(String(v.text ?? '')),
      ...(v.isError === true ? { isError: true } : {}),
    };
  }
  return { text: sanitizePlatformText(String(value ?? '')) };
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * 把 `imageModel` 归一成数组：兼容老配置的单个字符串，去空白、去空项、去重。
 * 数组本身可能是运行时从 `engine-config.json` 读进来的，类型上只是 `unknown`。
 */
function modelListOf(value: unknown): string[] {
  const raw = typeof value === 'string'
    ? value.split(/[\n,，;；]+/)
    : Array.isArray(value) ? value : [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}
