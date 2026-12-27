/**
 * 提示词适配。
 *
 * raw 的 ENV_PROMPT 是为「有立绘的桌面宿主」写的：末尾一整节讲动作词表，`journey.actions`
 * 也是从宿主 figure.json 读的。AstrBot 没有立绘，动作标记只会变成聊天里的乱码。
 * 所以这里在**不改 raw** 的前提下：
 *   1. 剥掉 `### 身体怎么动` 之后的内容；
 *   2. 追加一段聊天平台说明；
 *   3. 清洗 `music_pick` 这类 AstrBot 不存在的工具名。
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ACTION_HEADING = '### 身体怎么动';

/**
 * 「从哪儿出发」就是她家所在的城市。
 *
 * 上游模板里的措辞是「身体基准在 X（只是出发地，不是你的出生地或老家）」——
 * 它在强调别拿出发地编出生地，但模型会一并理解成「X 不算家」。回到 X 时
 * 明明就是回家（日程里可能还排着住处），却不肯承认。套壳在渲染后把这句改成
 * 「你的家是 X」，保留原来「别拿它编来历」的约束；不改 raw。
 */
const HOME_BASIS_RE =
  /\*\*身体基准在 ([^*\n]+?)\*\*（只是出发地，\*\*不是你的出生地或老家\*\*，\*\*别拿它编来历\*\*）/;

const HOME_EVENT_ROW_OLD = '| `journey.home` | 回到出发城市 |';
const HOME_EVENT_ROW_NEW = '| `journey.home` | 回家了（回到「从哪儿出发」的家所在城市） |';

function homeBasisLine(city: string): string {
  return `**你的家在 ${city}**（设置里「从哪儿出发」的那座城市就是你家所在的城市，`
    + `回到 ${city} 就是回家，不是来${city}旅游；气候体感也以这里为基准。`
    + '但**不是你的出生地或老家**，**别拿它编来历**）';
}

/** 把模板里的「只是出发地」改写成「家所在的城市」，并让人一眼知道回到这儿是回家。 */
export function rewriteHomeForChat(text: string): { text: string; changed: boolean } {
  let changed = false;
  let out = text.replace(HOME_BASIS_RE, (_whole: string, city: string) => {
    changed = true;
    return homeBasisLine(city);
  });
  if (out.includes(HOME_EVENT_ROW_OLD)) {
    out = out.replace(HOME_EVENT_ROW_OLD, HOME_EVENT_ROW_NEW);
    changed = true;
  }
  return { text: out, changed };
}

/** 她此刻和「家」的关系：就在家所在城市，或正在回去的路上。 */
export interface Homecoming {
  /** home = 目的地就是家所在的城市；returning = 这一程正往那儿走。 */
  readonly kind: 'home' | 'returning';
  /** 家所在的城市（「从哪儿出发」）。 */
  readonly city: string;
  /** returning 时这一程的出发城市。 */
  readonly from?: string;
}

/** 从上游 uiSnapshot() 的最小结构（mode/place/home/tripHome/leg）判「回家」。 */
export function detectHomecoming(snapshot: unknown): Homecoming | null {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const snap = snapshot as Record<string, unknown>;
  const homes = new Set<string>();
  for (const value of [snap.home, snap.tripHome]) {
    if (typeof value === 'string' && value.trim()) homes.add(value.trim());
  }
  if (!homes.size) return null;
  const place = snap.place && typeof snap.place === 'object' ? snap.place as Record<string, unknown> : null;
  const here = typeof place?.name === 'string' ? place.name.trim() : '';
  const mode = typeof snap.mode === 'string' ? snap.mode : '';
  if (mode === 'staying' && here && homes.has(here)) return { kind: 'home', city: here };
  if (mode === 'traveling') {
    const leg = snap.leg && typeof snap.leg === 'object' ? snap.leg as Record<string, unknown> : null;
    const to = typeof leg?.to === 'string' ? leg.to.trim() : '';
    if (!to || !homes.has(to)) return null;
    const from = typeof leg?.from === 'string' && leg.from.trim() ? leg.from.trim() : here;
    return { kind: 'returning', city: to, ...(from ? { from } : {}) };
  }
  return null;
}

function homecomingNowLine(home: Homecoming): string {
  if (home.kind === 'returning') {
    const route = home.from ? `（${home.from} → ${home.city}）` : '';
    return `【回家路上】你这一程是回「从哪儿出发」的家——${home.city}${route}。这是回家，不是去${home.city}旅游。`;
  }
  return `【回家】你此刻所在的城市就是「从哪儿出发」的家——${home.city}。你已经回家了，`
    + `这里是你家所在的城市，不是来${home.city}旅游。`
    + '日程里若还排着「今晚住」的酒店或住处，也不改变你已经回家这件事：被问「怎么回家了还住酒店」时，'
    + '先承认这是回家，再照实说日程里还排着住处；别否认回家、别改口说这里不是你家，'
    + '也别编「已经住回家里」这种没有的事实。';
}

/**
 * 给上游变量加「回家」标记：`journey.status` 写「回家 / 回家路上」，
 * `journey.now` 开头补一条明确口径（即使住处还排在日程里也要承认是回家）。
 * 不在回家状态时原样返回副本。
 */
export function markHomecomingVars(
  vars: Readonly<Record<string, string>>,
  home: Homecoming | null,
): Record<string, string> {
  const out: Record<string, string> = { ...vars };
  if (!home) return out;
  out['journey.status'] = home.kind === 'home'
    ? `回家｜${home.city}`
    : `回家路上｜${home.from ? `${home.from} → ` : ''}${home.city}`;
  out['journey.now'] = `${homecomingNowLine(home)}\n${String(vars['journey.now'] ?? '')}`;
  return out;
}

const CHAT_FOOTER = [
  '',
  '### 聊天平台',
  '',
  '你在聊天平台里，没有立绘、没有动作词表。不要输出【动作】形式的标记，',
  '也不要用括号写动作；只用文字说话。',
  '',
].join('\n');

export interface PromptFile {
  readonly text: string;
  readonly path: string;
  readonly hadActionSection: boolean;
}

/** 找到 `ENV_PROMPT.md`。优先上游 `raw/`；回退到插件根/仓库根。 */
export function findPromptFile(explicit?: string): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const rawEnv = process.env.JOURNEY_RAW_DIR?.trim();
  const candidates = [
    explicit,
    rawEnv ? join(rawEnv, 'ENV_PROMPT.md') : undefined,
    join(here, '..', 'raw', 'ENV_PROMPT.md'),
    join(here, '..', 'ENV_PROMPT.md'),
    join(process.cwd(), 'raw', 'ENV_PROMPT.md'),
    join(process.cwd(), 'plugin', 'astrbot_plugin_world_journey', 'raw', 'ENV_PROMPT.md'),
    join(process.cwd(), 'plugin', 'astrbot_plugin_world_journey', 'ENV_PROMPT.md'),
    join(process.cwd(), 'ENV_PROMPT.md'),
  ].filter((p): p is string => typeof p === 'string' && p.length > 0);
  for (const path of candidates) {
    if (existsSync(path)) return path;
  }
  throw new Error(`找不到 ENV_PROMPT.md（试过：${candidates.join('、')}）`);
}

export function readPromptFile(explicit?: string): PromptFile {
  const path = findPromptFile(explicit);
  const text = readFileSync(path, 'utf8');
  return { text, path, hadActionSection: text.includes(ACTION_HEADING) };
}

/** 去掉动作段，追加聊天平台说明。 */
export function stripActionSection(template: string): { text: string; stripped: boolean } {
  const index = template.indexOf(ACTION_HEADING);
  const base = index >= 0 ? template.slice(0, index).replace(/\s+$/, '') : template.replace(/\s+$/, '');
  return {
    text: `${base}\n${CHAT_FOOTER}`,
    stripped: index >= 0,
  };
}

/** 去掉 AstrBot 不存在的工具名；raw 的 nowSummary 里会出现。 */
export function sanitizePlatformText(text: string): string {
  return text
    .replace(/（装了一起听歌可用\s*music_pick）/g, '')
    .replace(/music_pick/g, '')
    // AstrBot 没有上游「她此刻」面板：共同行程改由插件命令维护。
    .replace(
      /要增删让他去「她此刻」面板改/g,
      '要增删让主人发 /journey_owner_plan 命令改（AstrBot 没有「她此刻」面板）',
    )
    .replace(/[ \t]+\n/g, '\n');
}

const VAR_RE = /\{\{\s*([\w.]+)\s*\}\}/g;

export interface RenderedPrompt {
  readonly text: string;
  readonly missing: string[];
  readonly path: string;
  readonly warnings: string[];
}

/** 读 raw 模板 → 剥动作段 → 替换变量。 */
export function buildPrompt(
  vars: Readonly<Record<string, string>>,
  promptPath?: string,
): RenderedPrompt {
  const file = readPromptFile(promptPath);
  const stripped = stripActionSection(file.text);
  const warnings: string[] = [];
  if (!stripped.stripped) {
    warnings.push('上游 ENV_PROMPT.md 里没找到「### 身体怎么动」，动作段可能改名了；请检查 adapter/prompt.ts。');
  }
  const missing = new Set<string>();
  const text = stripped.text.replace(VAR_RE, (whole, name: string) => {
    if (Object.prototype.hasOwnProperty.call(vars, name)) return vars[name] ?? '';
    missing.add(name);
    return whole;
  });
  const sanitized = sanitizePlatformText(text);
  const homed = rewriteHomeForChat(sanitized);
  if (!homed.changed) {
    warnings.push('上游 ENV_PROMPT.md 里没找到「身体基准在…（只是出发地…）」那句，回家口径未能改写；请检查 adapter/prompt.ts。');
  }
  return {
    text: homed.text,
    missing: [...missing],
    path: file.path,
    warnings,
  };
}
