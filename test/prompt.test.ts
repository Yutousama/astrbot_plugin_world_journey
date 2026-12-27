import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPrompt, detectHomecoming, markHomecomingVars, readPromptFile,
  rewriteHomeForChat, sanitizePlatformText, stripActionSection,
} from '../adapter/prompt.ts';

test('动作段被剥掉，并追加聊天平台说明', () => {
  const file = readPromptFile();
  assert.equal(file.hadActionSection, true, 'raw ENV_PROMPT 应该还有动作段；上游改名了要更新 prompt.ts');
  const stripped = stripActionSection(file.text);
  assert.equal(stripped.stripped, true);
  assert.equal(stripped.text.includes('journey.actions'), false);
  assert.equal(stripped.text.includes('身体怎么动'), false);
  assert.ok(stripped.text.includes('### 聊天平台'));
});

test('music_pick 被清洗', () => {
  const text = '刚到这儿。想听就搜一首（装了一起听歌可用 music_pick），搜到自己去放。';
  const out = sanitizePlatformText(text);
  assert.equal(out.includes('music_pick'), false);
  assert.equal(out.includes('一起听歌'), false);
});

test('buildPrompt 变量齐全时没有 missing', () => {
  const vars: Record<string, string> = {};
  for (const key of [
    'journey.version', 'journey.status', 'journey.now', 'journey.withUser',
    'journey.withUserNote', 'journey.ownerPlan',
    'journey.beatGap', 'journey.home', 'journey.homeFeel', 'journey.diary',
    'journey.imageLang',
  ]) vars[key] = `[${key}]`;
  const prompt = buildPrompt(vars);
  assert.deepEqual(prompt.missing, []);
  assert.equal(prompt.text.includes('{{'), false);
  assert.equal(prompt.text.includes('journey.actions'), false);
  assert.equal(prompt.text.includes('去「她此刻」面板改'), false);
  assert.ok(prompt.text.includes('/journey_owner_plan'));
});

test('「从哪儿出发」被说成家所在的城市，保留「别拿它编来历」的约束', () => {
  const file = readPromptFile();
  assert.ok(file.text.includes('只是出发地'), '上游模板的旧口径不在了，要检查 rewriteHomeForChat');
  const out = rewriteHomeForChat(file.text);
  assert.equal(out.changed, true);
  assert.equal(out.text.includes('只是出发地'), false);
  assert.ok(out.text.includes('**你的家在 {{journey.home}}**'));
  assert.ok(out.text.includes('回到 {{journey.home}} 就是回家'));
  assert.ok(out.text.includes('不是你的出生地或老家'));
  assert.ok(out.text.includes('别拿它编来历'));
  assert.ok(out.text.includes('| `journey.home` | 回家了（回到「从哪儿出发」的家所在城市） |'));
  assert.equal(out.text.includes('| `journey.home` | 回到出发城市 |'), false);
});

test('回家判定：此刻城市或在途目的地与「从哪儿出发」一致才算', () => {
  const stayingHome = { mode: 'staying', home: '兰州', tripHome: '兰州', place: { name: '兰州' }, leg: null };
  assert.deepEqual(detectHomecoming(stayingHome), { kind: 'home', city: '兰州' });
  assert.equal(detectHomecoming({ ...stayingHome, mode: 'home' }), null);
  assert.equal(detectHomecoming({ ...stayingHome, place: { name: '成都' } }), null);
  assert.equal(detectHomecoming({ ...stayingHome, home: '石家庄', tripHome: '兰州', place: { name: '成都' } }), null);
  assert.deepEqual(
    detectHomecoming({ ...stayingHome, mode: 'traveling', place: { name: '成都' }, leg: { from: '成都', to: '兰州' } }),
    { kind: 'returning', city: '兰州', from: '成都' },
  );
  assert.equal(
    detectHomecoming({ ...stayingHome, mode: 'traveling', place: { name: '成都' }, leg: { from: '成都', to: '西安' } }),
    null,
  );
  // 旅途中改过「从哪儿出发」：这一趟出发时的家也是家。
  assert.deepEqual(
    detectHomecoming({ ...stayingHome, home: '北京', tripHome: '兰州', place: { name: '兰州' } }),
    { kind: 'home', city: '兰州' },
  );
  assert.equal(detectHomecoming(null), null);
});

test('回家标记：status 改为回家，journey.now 开头补口径，不覆盖原始现状', () => {
  const vars = {
    'journey.status': '在目的地｜兰州',
    'journey.now': '在 兰州，当地 2026-05-01 八点（上午）。\n今晚住：兰州某酒店。',
  };
  const home = markHomecomingVars(vars, { kind: 'home', city: '兰州' });
  assert.equal(home['journey.status'], '回家｜兰州');
  assert.ok(home['journey.now'].startsWith('【回家】'));
  assert.ok(home['journey.now'].includes('怎么回家了还住酒店'));
  assert.ok(home['journey.now'].includes('先承认这是回家'));
  assert.ok(home['journey.now'].endsWith(vars['journey.now']));
  assert.equal(vars['journey.status'], '在目的地｜兰州', '不能改到上游原变量');

  const returning = markHomecomingVars(vars, { kind: 'returning', city: '兰州', from: '成都' });
  assert.equal(returning['journey.status'], '回家路上｜成都 → 兰州');
  assert.ok(returning['journey.now'].startsWith('【回家路上】'));
  assert.ok(returning['journey.now'].endsWith(vars['journey.now']));

  assert.deepEqual(markHomecomingVars(vars, null), vars);
});
