import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { createTestDb, seedHousehold, seedIngredient, seedInventoryLot } from '../fixtures/db.js';
import { LocationService } from '../../src/domain/locations/service.js';
import { ItemService, queryWords } from '../../src/domain/items/service.js';
import { PhotoService, loadPhotoSource, sniffImage } from '../../src/domain/photos/service.js';

const HH = 'hh_default';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'km-test-'));
process.env.KITCHEN_DATA_DIR = tmp;
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

// Smallest valid PNG header bytes are enough for sniffing
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);

describe('home items', () => {
  let db: Database.Database;
  let locs: LocationService;
  let items: ItemService;
  let hall: string, cabinet: string, drawer: string, kitchen: string;

  beforeEach(() => {
    db = createTestDb();
    seedHousehold(db);
    locs = new LocationService(db);
    items = new ItemService(db);
    const mk = (name: string, type: 'room' | 'cabinet' | 'drawer', parent?: string, description?: string) =>
      locs.create({ household_id: HH, name, location_type: type, storage_environment: 'ambient', parent_location_id: parent, description }).location_id;
    hall = mk('Hall', 'room');
    cabinet = mk('Hall cabinet', 'cabinet', hall);
    drawer = mk('Tool drawer', 'drawer', cabinet, 'second from top');
    kitchen = mk('Kitchen', 'room');
  });

  it('nests floor > room > drawer', () => {
    const floor = locs.create({ household_id: HH, name: 'Ground floor', location_type: 'floor', storage_environment: 'ambient', position_order: 0 });
    const bed = locs.create({ household_id: HH, name: 'Bedroom', location_type: 'room', storage_environment: 'ambient', parent_location_id: floor.location_id });
    const d = locs.create({ household_id: HH, name: 'Bedside drawer', location_type: 'drawer', storage_environment: 'ambient', parent_location_id: bed.location_id });
    items.add({ household_id: HH, name: 'Charger', location_id: d.location_id });
    expect(items.search(HH, 'charger').items[0].location_path).toBe('Ground floor › Bedroom › Bedside drawer');
    expect(items.list(HH, { location_id: floor.location_id, include_sublocations: true })).toHaveLength(1);
  });

  it('stores location description and builds a path', () => {
    expect(locs.get(drawer)!.description).toBe('second from top');
    expect(locs.pathString(drawer)).toBe('Hall › Hall cabinet › Tool drawer');
  });

  it('finds "where is the blue screwdriver" by description words', () => {
    items.add({ household_id: HH, name: 'Screwdriver', description: 'blue handle, flat head', category: 'Tools', location_id: drawer });
    items.add({ household_id: HH, name: 'Screwdriver', description: 'red handle, philips', location_id: drawer });
    items.add({ household_id: HH, name: 'Blue pen', location_id: kitchen });
    const r = items.search(HH, 'where is the blue screwdriver?');
    expect(r.match).toBe('all_words');
    expect(r.items).toHaveLength(1);
    expect(r.items[0].description).toContain('blue');
    expect(r.items[0].location_path).toBe('Hall › Hall cabinet › Tool drawer');
    expect(r.items[0].category).toBe('tools');
  });

  it('falls back to partial matches when not every word matches', () => {
    items.add({ household_id: HH, name: 'Screwdriver', description: 'red handle', location_id: drawer });
    const r = items.search(HH, 'green screwdriver');
    expect(r.match).toBe('partial');
    expect(r.items[0].name).toBe('Screwdriver');
    expect(items.search(HH, 'hammer').match).toBe('none');
  });

  it('matches plurals and the location name', () => {
    items.add({ household_id: HH, name: 'Battery', tags: ['AA'], location_id: drawer });
    expect(items.search(HH, 'batteries').items).toHaveLength(1);
    expect(items.search(HH, 'aa tool drawer').items).toHaveLength(1);
    expect(queryWords('where are my scissors')).toEqual(['scissor']);
  });

  it('records moves, taken out and history', () => {
    const it1 = items.add({ household_id: HH, name: 'Tape measure', location_id: drawer });
    items.move(it1.item_id, null, 'taken out');
    expect(items.list(HH, { unplaced: true })).toHaveLength(1);
    const moved = items.move(it1.item_id, kitchen);
    expect(moved.location_path).toBe('Kitchen');
    const h = items.history(it1.item_id);
    expect(h.map((e) => e.event_type)).toEqual(['added', 'moved', 'moved']);
    expect(h[1].from_location_id).toBe(drawer);
    expect(h[2].to_location_id).toBe(kitchen);
  });

  it('lists items in a room including drawers inside it', () => {
    items.add({ household_id: HH, name: 'Hammer', location_id: drawer });
    items.add({ household_id: HH, name: 'Umbrella', location_id: hall });
    expect(items.list(HH, { location_id: hall })).toHaveLength(1);
    expect(items.list(HH, { location_id: hall, include_sublocations: true })).toHaveLength(2);
  });

  it('removes softly and rejects unknown locations', () => {
    const it1 = items.add({ household_id: HH, name: 'Old charger', location_id: drawer });
    items.remove(it1.item_id, 'broken');
    expect(items.search(HH, 'charger').items).toHaveLength(0);
    expect(() => items.add({ household_id: HH, name: 'x', location_id: 'loc_nope' })).toThrow(/Location not found/);
  });

  it('addMany is all or nothing', () => {
    expect(() =>
      items.addMany([
        { household_id: HH, name: 'Glue', location_id: drawer },
        { household_id: HH, name: '', location_id: drawer },
      ]),
    ).toThrow();
    expect(items.list(HH)).toHaveLength(0);
  });

  it('refuses to archive a non-empty location and to make loops', () => {
    items.add({ household_id: HH, name: 'Hammer', location_id: drawer });
    expect(() => locs.archive(drawer)).toThrow(/not empty/);
    expect(() => locs.update(hall, { parent_location_id: drawer })).toThrow(/own child/);
    const empty = locs.create({ household_id: HH, name: 'Spare', location_type: 'drawer', storage_environment: 'ambient', parent_location_id: cabinet });
    expect(locs.archive(empty.location_id).active).toBe(false);
  });

  it('finds kitchen food lots too', () => {
    seedIngredient(db, 'ing_rice', 'rice', 'grain');
    seedInventoryLot(db, 'lot_rice', HH, 'ing_rice', 2, 'kg');
    db.prepare('UPDATE inventory_lots SET display_label = ?, location_id = ? WHERE inventory_lot_id = ?').run('Basmati rice', kitchen, 'lot_rice');
    const food = items.searchFood(HH, 'rice');
    expect(food).toHaveLength(1);
    expect(food[0].location_path).toBe('Kitchen');
  });

  it('saves photos, sets the main one and deletes files', async () => {
    const photos = new PhotoService(db);
    const p1 = photos.save(drawer, PNG);
    expect(p1.is_primary).toBe(true);
    expect(p1.mime_type).toBe('image/png');
    const p2 = photos.save(drawer, await loadPhotoSource({ image_base64: 'data:image/png;base64,' + PNG.toString('base64') }), { make_primary: true });
    expect(photos.get(p1.photo_id)!.is_primary).toBe(false);
    photos.delete(p2.photo_id);
    expect(photos.get(p1.photo_id)!.is_primary).toBe(true);
    expect(fs.existsSync(path.join(tmp, 'data', 'photos', p2.file_name))).toBe(false);
    expect(() => photos.save(drawer, Buffer.from('hello, not an image'))).toThrow(/Not a supported image/);
  });

  it('only imports photo files from allowed folders', async () => {
    const allowed = path.join(tmp, 'inbox');
    fs.mkdirSync(allowed, { recursive: true });
    fs.writeFileSync(path.join(allowed, 'a.png'), PNG);
    fs.writeFileSync(path.join(tmp, 'secret.png'), PNG);
    process.env.KITCHEN_PHOTO_IMPORT_DIRS = allowed;
    expect(sniffImage(await loadPhotoSource({ file_path: path.join(allowed, 'a.png') }))).toEqual(['image/png', 'png']);
    await expect(loadPhotoSource({ file_path: path.join(allowed, '..', 'secret.png') })).rejects.toThrow(/outside/);
    await expect(loadPhotoSource({})).rejects.toThrow(/exactly one/);
  });
});
