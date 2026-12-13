import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type Database from 'better-sqlite3';
import { createTestDb, seedHousehold } from '../fixtures/db.js';
import { LocationService } from '../../src/domain/locations/service.js';
import { ItemService } from '../../src/domain/items/service.js';
import { LlmService, parseDetection } from '../../src/domain/llm/service.js';

const HH = 'hh_default';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'km-iphoto-'));
process.env.KITCHEN_DATA_DIR = tmp;
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40)]);

describe('parseDetection', () => {
  it('reads plain 0–1000 boxes inside code fences and think blocks', () => {
    const r = parseDetection('<think>hmm</think>```json\n{"items":[{"name":"Blue screwdriver","category":"Tools","box":[100,120,545,180]}]}\n```');
    expect(r).toEqual([{ name: 'Blue screwdriver', category: 'tools', description: null, box: [100, 120, 545, 180] }]);
  });
  it('scales fractions and pixels, fixes swapped corners and drops junk', () => {
    const r = parseDetection(
      JSON.stringify([
        { name: 'key', box: [0.5, 0.5, 0.25, 0.25] },
        { label: 'tape', bbox: { x: 600, y: 300, w: 600, h: 150 } },
        { name: 'tiny', box: [10, 10, 11, 11] },
        { name: 'no box' },
      ]),
      1200,
      600,
    );
    expect(r).toEqual([
      { name: 'key', category: null, description: null, box: [250, 250, 500, 500] },
      { name: 'tape', category: null, description: null, box: [500, 500, 1000, 750] },
    ]);
  });
  it('reads Gemini box_2d order (y, x)', () => {
    expect(parseDetection('{"items":[{"name":"pen","box_2d":[100,200,300,400]}]}')[0].box).toEqual([200, 100, 400, 300]);
  });
  it('fails clearly when there is no JSON', () => {
    expect(() => parseDetection('I see a drawer')).toThrow(/no JSON/);
  });
});

describe('item photos and LLM settings', () => {
  let db: Database.Database;
  let items: ItemService;
  let drawer: string;

  beforeEach(() => {
    db = createTestDb();
    seedHousehold(db);
    items = new ItemService(db);
    drawer = new LocationService(db).create({ household_id: HH, name: 'Tool drawer', location_type: 'drawer', storage_environment: 'ambient' })
      .location_id;
  });

  it('stores, replaces and clears an item picture', () => {
    const it0 = items.add({ household_id: HH, name: 'screwdriver', location_id: drawer });
    expect(it0.photo_url).toBeNull();
    const a = items.setPhoto(it0.item_id, JPEG, { source_photo_id: 'photo_x', box: [1, 2, 3000, 4] });
    expect(a.photo_url).toMatch(/^\/photos\/iphoto_.*\.jpg$/);
    expect(a.photo_box).toEqual([1, 2, 1000, 4]);
    expect(a.photo_source_id).toBe('photo_x');
    const fileA = path.join(tmp, 'data', a.photo_url!);
    expect(fs.existsSync(fileA)).toBe(true);
    const b = items.setPhoto(it0.item_id, JPEG);
    expect(fs.existsSync(fileA)).toBe(false);
    expect(b.photo_box).toBeNull();
    expect(items.search(HH, 'screwdriver').items[0].photo_url).toBe(b.photo_url);
    const c = items.clearPhoto(it0.item_id);
    expect(c.photo_url).toBeNull();
    expect(fs.existsSync(path.join(tmp, 'data', b.photo_url!))).toBe(false);
    expect(() => items.setPhoto(it0.item_id, Buffer.from('not an image at all'))).toThrow(/Not a supported image/);
  });

  it('keeps the API key private and talks to an OpenAI-compatible API', async () => {
    const seen: { auth?: string; body?: { model: string; messages: { content: unknown }[] } } = {};
    const server = http.createServer((req, res) => {
      let data = '';
      req.on('data', (c) => (data += c));
      req.on('end', () => {
        seen.auth = req.headers.authorization;
        res.setHeader('content-type', 'application/json');
        if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'vis-b' }, { id: 'vis-a' }] }));
        seen.body = JSON.parse(data);
        res.end(JSON.stringify({ choices: [{ message: { content: '{"items":[{"name":"blue screwdriver","box":[1,2,300,400]}]}' } }] }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    try {
      const llm = new LlmService(db);
      expect(llm.publicSettings().configured).toBe(false);
      await expect(llm.detect({ image: 'abc' })).rejects.toThrow(/Settings/);
      const pub = llm.save({ base_url: `http://127.0.0.1:${port}/v1/`, model: 'vis-a', api_key: 'sk-secret-1234' });
      expect(pub).toEqual({ base_url: `http://127.0.0.1:${port}/v1`, model: 'vis-a', has_key: true, key_hint: '…1234', configured: true });
      expect(JSON.stringify(pub)).not.toContain('secret');
      expect(await llm.models()).toEqual(['vis-a', 'vis-b']);
      expect(seen.auth).toBe('Bearer sk-secret-1234');
      items.add({ household_id: HH, name: 'tape measure', location_id: drawer });
      const r = await llm.detect({ image: 'data:image/jpeg;base64,AAAA', known_items: ['tape measure'], place_name: 'Tool drawer' });
      expect(r.items[0]).toMatchObject({ name: 'blue screwdriver', box: [1, 2, 300, 400] });
      expect(seen.body!.model).toBe('vis-a');
      expect(JSON.stringify(seen.body!.messages)).toContain('tape measure');
      expect(JSON.stringify(seen.body!.messages)).toContain('data:image/jpeg;base64,AAAA');
      llm.save({ api_key: '' });
      expect(llm.publicSettings().has_key).toBe(false);
      expect(() => llm.save({ base_url: 'ftp://x' })).toThrow(/http/);
    } finally {
      server.close();
    }
  });
});
