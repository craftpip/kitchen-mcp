import type Database from 'better-sqlite3';
import { kitchenError, ErrorCode } from '../../shared/errors/catalogue.js';
import type { PhotoBox } from '../items/service.js';

/** Connection to any OpenAI-compatible API (OpenAI, Ollama, llama-server, opencode-openai...). */
export interface LlmSettings {
  base_url: string;
  api_key: string;
  model: string;
}

export interface PublicLlmSettings {
  base_url: string;
  model: string;
  has_key: boolean;
  key_hint: string | null;
  configured: boolean;
}

export interface DetectedItem {
  name: string;
  category: string | null;
  description: string | null;
  box: PhotoBox;
}

export interface DetectInput {
  /** data: URL or plain base64 of a JPEG/PNG/WebP */
  image: string;
  width?: number;
  height?: number;
  place_name?: string;
  known_items?: string[];
}

const KEY = 'llm';
const TIMEOUT_MS = 240_000;

export class LlmService {
  constructor(private db: Database.Database) {}

  settings(): LlmSettings {
    const row = this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(KEY) as { value: string } | undefined;
    const v = row ? (JSON.parse(row.value) as Partial<LlmSettings>) : {};
    return { base_url: v.base_url ?? '', api_key: v.api_key ?? '', model: v.model ?? '' };
  }

  publicSettings(): PublicLlmSettings {
    const s = this.settings();
    return {
      base_url: s.base_url,
      model: s.model,
      has_key: s.api_key !== '',
      key_hint: s.api_key ? `…${s.api_key.slice(-4)}` : null,
      configured: s.base_url !== '' && s.model !== '',
    };
  }

  /** api_key: undefined keeps the saved key, '' clears it. */
  save(input: { base_url?: string; model?: string; api_key?: string }): PublicLlmSettings {
    const cur = this.settings();
    const next: LlmSettings = {
      base_url: input.base_url !== undefined ? normaliseBaseUrl(input.base_url) : cur.base_url,
      model: input.model !== undefined ? input.model.trim() : cur.model,
      api_key: input.api_key !== undefined ? input.api_key.trim() : cur.api_key,
    };
    if (next.base_url && !/^https?:\/\//i.test(next.base_url)) {
      throw kitchenError(ErrorCode.INVALID_ARGUMENT, 'Base URL must start with http:// or https://');
    }
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(KEY, JSON.stringify(next), new Date().toISOString());
    return this.publicSettings();
  }

  /** Model ids from GET /models. Unsaved base_url/api_key can be tried first. */
  async models(override?: { base_url?: string; api_key?: string }): Promise<string[]> {
    const s = this.settings();
    const base = override?.base_url ? normaliseBaseUrl(override.base_url) : s.base_url;
    const key = override?.api_key !== undefined && override.api_key !== '' ? override.api_key : s.api_key;
    if (!base) throw kitchenError(ErrorCode.INVALID_ARGUMENT, 'Set the base URL first');
    const res = await call(`${base}/models`, key, undefined, 30_000);
    const data = (res as { data?: { id: string }[] }).data ?? [];
    return data.map((m) => m.id).sort();
  }

  /** Send a short text message and return the reply. */
  async test(): Promise<{ model: string; reply: string; ms: number }> {
    const s = this.require();
    const t = Date.now();
    const reply = await this.chat(s, [{ role: 'user', content: 'Reply with the single word: ready' }]);
    return { model: s.model, reply: reply.slice(0, 200), ms: Date.now() - t };
  }

  /** Find the separate objects in a drawer photo, with boxes in 0–1000 coordinates. */
  async detect(input: DetectInput): Promise<{ model: string; items: DetectedItem[]; ms: number }> {
    const s = this.require();
    const image = input.image.startsWith('data:') ? input.image : `data:image/jpeg;base64,${input.image}`;
    const known = (input.known_items ?? []).filter(Boolean).slice(0, 80);
    const prompt = [
      `This is a photo of a storage place${input.place_name ? ` called "${input.place_name}"` : ''} (a drawer, shelf, box or cabinet).`,
      'List every separate object you can see. For each object give:',
      '- name: short and specific, with colour or brand when it helps tell things apart (e.g. "blue screwdriver", "AA batteries")',
      '- category: one lowercase word such as tools, electronics, cables, batteries, stationery, medicine, documents, kitchen, cleaning, clothing, toys, other',
      '- description: a few words, or null',
      '- box: [x1, y1, x2, y2], the tight bounding box of that object as integers from 0 to 1000, relative to the image width (x) and height (y), with 0,0 at the top left',
      known.length ? `These items are already recorded here; when you see one, use exactly this name: ${JSON.stringify(known)}` : '',
      'Several identical things lying together (a pack of batteries, a bundle of pens) can be one entry.',
      'Answer with JSON only, no prose: {"items":[{"name":"...","category":"...","description":null,"box":[x1,y1,x2,y2]}]}',
    ]
      .filter(Boolean)
      .join('\n');
    const t = Date.now();
    const reply = await this.chat(s, [
      { role: 'system', content: 'You find objects in photos and answer with JSON only.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: image } },
        ],
      },
    ]);
    const items = parseDetection(reply, input.width, input.height);
    return { model: s.model, items, ms: Date.now() - t };
  }

  private require(): LlmSettings {
    const s = this.settings();
    if (!s.base_url || !s.model) {
      throw kitchenError(ErrorCode.INVALID_ARGUMENT, 'No AI model is set up. Open Settings in the dashboard first.', {
        recoverable: true,
      });
    }
    return s;
  }

  private async chat(s: LlmSettings, messages: unknown[]): Promise<string> {
    const res = (await call(`${s.base_url}/chat/completions`, s.api_key, { model: s.model, messages, stream: false }, TIMEOUT_MS)) as {
      choices?: { message?: { content?: unknown } }[];
    };
    const content = res.choices?.[0]?.message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.map((p) => (typeof p === 'string' ? p : ((p as { text?: string }).text ?? ''))).join('');
    }
    throw kitchenError(ErrorCode.INTEGRATION_UNAVAILABLE, 'The model returned no text', { details: { response: res } });
  }
}

function normaliseBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
}

async function call(url: string, apiKey: string, body: unknown, timeoutMs: number): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
    throw kitchenError(
      ErrorCode.INTEGRATION_UNAVAILABLE,
      timedOut ? `The AI API did not answer within ${Math.round(timeoutMs / 1000)} s` : `Could not reach the AI API: ${String(e)}`,
      { details: { url }, recoverable: true },
    );
  }
  const text = await res.text();
  if (!res.ok) {
    let msg = text.slice(0, 500);
    try {
      const j = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
      msg = (typeof j.error === 'string' ? j.error : j.error?.message) ?? j.message ?? msg;
    } catch {
      /* keep raw text */
    }
    throw kitchenError(ErrorCode.INTEGRATION_UNAVAILABLE, `AI API error ${res.status}: ${msg}`, {
      details: { url },
      recoverable: true,
    });
  }
  try {
    return JSON.parse(text);
  } catch {
    throw kitchenError(ErrorCode.INTEGRATION_UNAVAILABLE, 'The AI API did not return JSON', {
      details: { url, body: text.slice(0, 300) },
    });
  }
}

/**
 * Pull the item list out of a model reply. Accepts code fences, <think> blocks,
 * a bare array, boxes as arrays or {x1,y1,x2,y2}, and 0–1 fractions or pixels
 * instead of 0–1000.
 */
export function parseDetection(reply: string, width?: number, height?: number): DetectedItem[] {
  const text = reply.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/```(?:json)?/gi, '');
  const start = text.search(/[[{]/);
  if (start < 0) throw kitchenError(ErrorCode.INTEGRATION_UNAVAILABLE, 'The model reply had no JSON', { details: { reply: reply.slice(0, 500) } });
  let parsed: unknown;
  const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    throw kitchenError(ErrorCode.INTEGRATION_UNAVAILABLE, 'Could not read the JSON in the model reply', {
      details: { reply: reply.slice(0, 500) },
    });
  }
  const list = (Array.isArray(parsed) ? parsed : ((parsed as { items?: unknown[]; objects?: unknown[] }).items ?? (parsed as { objects?: unknown[] }).objects ?? [])) as Record<string, unknown>[];

  const out: DetectedItem[] = [];
  for (const it of list) {
    if (!it || typeof it !== 'object') continue;
    const name = String(it.name ?? it.label ?? '').trim();
    let raw = it.box ?? it.bbox ?? it.bounding_box ?? it.box_2d;
    if (!name || raw == null) continue;
    if (!Array.isArray(raw) && typeof raw === 'object') {
      const o = raw as Record<string, number>;
      raw = o.w !== undefined || o.width !== undefined
        ? [o.x, o.y, o.x + (o.w ?? o.width), o.y + (o.h ?? o.height)]
        : [o.x1 ?? o.xmin ?? o.left, o.y1 ?? o.ymin ?? o.top, o.x2 ?? o.xmax ?? o.right, o.y2 ?? o.ymax ?? o.bottom];
    }
    if (!Array.isArray(raw) || raw.length !== 4) continue;
    let b = raw.map(Number);
    if (b.some((n) => !Number.isFinite(n))) continue;
    if (it.box_2d !== undefined && it.box === undefined) b = [b[1], b[0], b[3], b[2]]; // Gemini order: y1,x1,y2,x2
    const max = Math.max(...b);
    if (max <= 1.0001) b = b.map((n) => n * 1000);
    else if (max > 1000 && width && height) b = [(b[0] / width) * 1000, (b[1] / height) * 1000, (b[2] / width) * 1000, (b[3] / height) * 1000];
    const c = (n: number) => Math.round(Math.min(1000, Math.max(0, n)));
    const box: PhotoBox = [c(Math.min(b[0], b[2])), c(Math.min(b[1], b[3])), c(Math.max(b[0], b[2])), c(Math.max(b[1], b[3]))];
    if (box[2] - box[0] < 5 || box[3] - box[1] < 5) continue;
    out.push({
      name,
      category: it.category ? String(it.category).toLowerCase().trim() : null,
      description: it.description ? String(it.description) : null,
      box,
    });
  }
  return out;
}
