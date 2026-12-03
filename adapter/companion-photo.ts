import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export interface CompanionPhotoContext {
  readonly cast: 'auto' | 'solo' | 'scene';
  readonly authoredPrompt?: string;
  readonly legacyAuthoredPrompt?: string;
  readonly companion?: { readonly name: string; readonly reference?: string };
  readonly buildFallback?: () => Promise<string>;
  readonly collage: boolean;
  readonly roleDescription: string;
}

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function companionFromState(value: unknown, cityId: string, references: readonly string[]): CompanionPhotoContext['companion'] {
  const pledge = record(record(value).pledge);
  const arrivedAt = text(pledge.arrivedAt);
  if (!cityId || pledge.cityId !== cityId || !Number.isFinite(Date.parse(arrivedAt))) return undefined;
  const rawName = (Array.isArray(pledge.withPets) ? pledge.withPets.map(text).find(Boolean) : '') || text(pledge.withPet);
  const name = rawName.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80);
  if (!name) return undefined;
  const pool = [...new Set(references.filter(Boolean))].sort();
  const seed = JSON.stringify([text(pledge.inviteId), text(pledge.acceptedAt), arrivedAt]);
  const reference = pool.length ? pool[createHash('sha256').update(seed).digest().readUInt32BE(0) % pool.length] : undefined;
  return { name, ...(reference ? { reference } : {}) };
}

export async function readCompanionState(path: string): Promise<unknown> {
  try {
    return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')) as unknown;
  } catch {
    return null;
  }
}

/** 旧引擎没有导演接口；保持工具声明的长度边界，拒绝空白与明显的报错/拒答。 */
export function authoredPhotoText(value: unknown): string {
  const prompt = text(value).slice(0, 300).trimEnd();
  const body = prompt.replace(/^```[\w-]*\s*|\s*```$/g, '').trim()
    .replace(/^(?:prompt|提示词|生图提示词)\s*[:：]\s*/i, '')
    .replace(/^["'“]|["'”]$/g, '').trim();
  if (body.length < 6 || /^(?:sorry|i cannot|i'm unable|无法|抱歉|对不起|错误|error)/i.test(body)) return '';
  return prompt;
}

/** 本地助手只读标准输入、只向标准输出写入一张 JPEG，不创建持久文件。 */
export async function composeCompanionReference(
  images: readonly Uint8Array[], limits: { maxSide: number; maxBytes: number },
): Promise<Uint8Array> {
  const python = process.env.JOURNEY_COLLAGE_PYTHON;
  const script = process.env.JOURNEY_COLLAGE_SCRIPT;
  if (!python || !script) throw new Error('本地拼图助手未配置');
  if (images.length !== 2 || images.some((image) => image.byteLength > 12 * 1024 * 1024)) throw new Error('拼图输入无效或过大');
  const payload = JSON.stringify({ images: images.map((image) => Buffer.from(image).toString('base64')), ...limits });
  return await new Promise<Buffer>((resolve, reject) => {
    const proc = spawn(python, [script], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => proc.kill(), 5000);
    proc.once('error', () => { clearTimeout(timer); reject(new Error('无法启动本地拼图助手')); });
    proc.stdin.on('error', () => {});
    proc.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limits.maxBytes) proc.kill();
      else chunks.push(chunk);
    });
    proc.once('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || size === 0 || size > limits.maxBytes) reject(new Error('本地拼图失败或超出大小限制'));
      else resolve(Buffer.concat(chunks));
    });
    proc.stdin.end(payload);
  });
}
