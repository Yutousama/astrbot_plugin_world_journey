export interface PortraitFacts {
  readonly place?: string;
  readonly clock?: string;
  readonly weather?: string;
  readonly daylit?: boolean;
  readonly mood?: string;
}

// 只剔除沿用/锁定衣服的指令，不删「穿红外套」等本次明确指定的衣着，也不损伤同句的身份约束。
export function withoutFixedWardrobe(prompt: string): string {
  const garment = '(?:衣服|服装|穿着|着装|衣着|衣物|造型穿搭|穿搭|服饰)';
  const keep = '(?:保持|保留|沿用|照搬|照抄|复刻|维持|锁定)';
  return prompt
    .replace(new RegExp(`(保持|保留|维持)([^。；;！!？?\\n]{1,90}?)(和|与|及|、)${garment}(?=完全一致|不变|一致|[，。；,;\\n]|$)`, 'g'), '$1$2')
    .replace(new RegExp(`(?<!不要)(?<!无需)(?<!不必)(?<!不)${keep}(?:住)?(?:原图|参考图|原来|原有|相同|同样|原本|原)?(?:中|里)?(?:的)?(?:同款|原样)?${garment}(?:完全一致|不变|一致|原样)?(?=[，、,；;。.!！?？\\n]|$)[，、,；;]?`, 'g'), '')
    .replace(new RegExp(`${garment}(?:和|与|按|以)(?:原图|参考图)(?:中|里)?(?:一致|相同|为准|不变)[，、,；;]?`, 'g'), '')
    .replace(/(?<!not )\b(?:keep|retain|preserve|reuse|copy|wear)\s+(?:(?:the|their|her|his|original|same|reference)\s+){0,5}(?:outfits?|clothes|clothing|wardrobe)(?:\s+(?:unchanged|the same|from the reference(?: image)?))?[,;]?/gi, '')
    .replace(/只重画背景和姿态[，,；;]?/g, '重画背景、姿态和衣着，')
    .replace(/(^|\n)[，、,；;。 ]+/g, '$1').trim();
}

export function dressForTemperature(temp: number): string {
  if (temp <= 2) return '厚羽绒服或厚棉服，配保暖内搭';
  if (temp <= 10) return '保暖外套或大衣，搭配毛衣或其他保暖内搭';
  if (temp <= 17) return '长袖叠穿，搭配薄外套或针织衫';
  if (temp <= 24) return '长袖或轻便衣着，按室内外环境决定是否加薄外套';
  return '轻薄透气的衣物';
}

export function portraitDirection(prompt: string, facts: PortraitFacts = {}, hasReference = true): string {
  const { place, clock, weather, mood } = facts;
  const hour = clock && /^\d{2}:\d{2}$/.test(clock) ? Number(clock.slice(0, 2)) : undefined;
  const daylit = facts.daylit ?? (hour === undefined ? undefined : hour >= 7 && hour < 18);
  const forecast = daylit === undefined ? undefined : (daylit ? /(?:白天|日间)\s*(-?\d+(?:\.\d+)?)\s*(?:℃|°C)/i : /(?:夜里|夜间|晚上)\s*(-?\d+(?:\.\d+)?)\s*(?:℃|°C)/i).exec(weather ?? '');
  const temp = forecast ? Number(forecast[1]) : undefined;
  const context = [place, clock ? `当地 ${clock}` : '', weather?.replace(/^天气[:：]\s*/, '')].filter(Boolean).join('，');
  const hint = temp === undefined ? '' : `，按${daylit ? '白天' : '夜间'}预报 ${temp}℃ 可选${dressForTemperature(temp)}`;
  return `${withoutFixedWardrobe(prompt)}\n服装按${context ? `拍摄条件（${context}）` : '画面所述的地点、时段和天气'}及室内外活动搭配${hint}。${hasReference ? '参考图只用于辨认角色，不要求沿用衣服。' : ''}\n表情按${mood ? `已知心情（${mood}）、` : ''}本次描述中的情绪、动作和互动自然变化；没有情绪线索时按场景自然表现，不固定微笑。${hasReference ? '不照搬参考图中的表情。' : ''}`;
}
