import type Database from 'better-sqlite3';
import { generateId } from '../../shared/ids.js';
import { kitchenError, ErrorCode } from '../../shared/errors/catalogue.js';
import { LocationService } from '../locations/service.js';
import fs from 'node:fs';
import path from 'node:path';
import { photosDir, sniffImage, MAX_PHOTO_BYTES } from '../photos/service.js';

/** Box in 0–1000 coordinates of the source photo: [x1, y1, x2, y2]. */
export type PhotoBox = [number, number, number, number];

export interface Item {
  item_id: string;
  household_id: string;
  name: string;
  category: string | null;
  description: string | null;
  quantity: number;
  unit: string;
  location_id: string | null;
  location_path: string | null;
  tags: string[];
  notes: string | null;
  active: boolean;
  /** The item's own picture, usually cropped from a drawer photo */
  photo_url: string | null;
  photo_source_id: string | null;
  photo_box: PhotoBox | null;
  created_at: string;
  updated_at: string;
}

export interface ItemEvent {
  event_id: string;
  item_id: string;
  event_type: 'added' | 'moved' | 'updated' | 'removed';
  from_location_id: string | null;
  to_location_id: string | null;
  note: string | null;
  created_at: string;
}

export interface AddItemInput {
  household_id: string;
  name: string;
  location_id?: string;
  category?: string;
  description?: string;
  quantity?: number;
  unit?: string;
  tags?: string[];
  notes?: string;
}

export interface UpdateItemInput {
  name?: string;
  category?: string | null;
  description?: string | null;
  quantity?: number;
  unit?: string;
  tags?: string[];
  notes?: string | null;
}

export interface FoodLotHit {
  inventory_lot_id: string;
  display_label: string;
  quantity_value: number;
  quantity_unit: string;
  location_id: string | null;
  location_path: string | null;
}

interface ItemRow {
  item_id: string;
  household_id: string;
  name: string;
  category: string | null;
  description: string | null;
  quantity: number;
  unit: string;
  location_id: string | null;
  tags: string;
  notes: string | null;
  active: number;
  photo_file: string | null;
  photo_source_id: string | null;
  photo_box: string | null;
  created_at: string;
  updated_at: string;
}

const STOPWORDS = new Set([
  'a', 'an', 'the', 'my', 'our', 'is', 'are', 'it', 'its', 'where', 'wheres', "where's", 'what', 'which',
  'did', 'do', 'i', 'we', 'keep', 'kept', 'put', 'find', 'of', 'in', 'on', 'at', 'to', 'some', 'any', 'please',
]);

/** Lower-cased search words without filler words or LIKE wildcards; plurals trimmed. */
export function queryWords(query: string): string[] {
  const raw = query.toLowerCase().replace(/[%_?!.,;:"]/g, ' ').split(/\s+/).filter(Boolean);
  const words = raw.filter((w) => !STOPWORDS.has(w));
  return (words.length ? words : raw).map((w) => {
    if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'y';
    if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
    return w;
  });
}

function cleanTags(tags: string[] | undefined): string[] {
  return [...new Set((tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean))];
}

export class ItemService {
  private locations: LocationService;

  constructor(private db: Database.Database) {
    this.locations = new LocationService(db);
  }

  private toItem(row: ItemRow): Item {
    const { photo_file, ...rest } = row;
    return {
      ...rest,
      photo_url: photo_file ? `/photos/${photo_file}` : null,
      photo_box: row.photo_box ? (JSON.parse(row.photo_box) as PhotoBox) : null,
      tags: JSON.parse(row.tags) as string[],
      active: row.active === 1,
      location_path: row.location_id ? this.locations.pathString(row.location_id) : null,
    };
  }

  private event(itemId: string, type: ItemEvent['event_type'], from: string | null, to: string | null, note?: string): void {
    this.db
      .prepare(
        `INSERT INTO item_events (event_id, item_id, event_type, from_location_id, to_location_id, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(generateId('ievt'), itemId, type, from, to, note ?? null, new Date().toISOString());
  }

  get(itemId: string): Item | undefined {
    const row = this.db.prepare('SELECT * FROM items WHERE item_id = ?').get(itemId) as ItemRow | undefined;
    return row ? this.toItem(row) : undefined;
  }

  /** Store a picture of the item (replaces the old one). */
  setPhoto(itemId: string, buf: Buffer, opts?: { source_photo_id?: string; box?: PhotoBox }): Item {
    const item = this.require(itemId);
    if (buf.length > MAX_PHOTO_BYTES) {
      throw kitchenError(ErrorCode.INVALID_ARGUMENT, 'Photo is too large', { details: { size_bytes: buf.length } });
    }
    const kind = sniffImage(buf);
    if (!kind) throw kitchenError(ErrorCode.INVALID_ARGUMENT, 'Not a supported image', { recoverable: true });
    const old = (this.db.prepare('SELECT photo_file FROM items WHERE item_id = ?').get(itemId) as { photo_file: string | null })
      .photo_file;
    const fileName = `${generateId('iphoto')}.${kind[1]}`;
    fs.writeFileSync(path.join(photosDir(), fileName), buf);
    const box = opts?.box ? JSON.stringify(opts.box.map((n) => Math.round(Math.min(1000, Math.max(0, n))))) : null;
    this.db
      .prepare('UPDATE items SET photo_file = ?, photo_source_id = ?, photo_box = ?, updated_at = ? WHERE item_id = ?')
      .run(fileName, opts?.source_photo_id ?? null, box, new Date().toISOString(), item.item_id);
    if (old) fs.rmSync(path.join(photosDir(), old), { force: true });
    return this.require(itemId);
  }

  clearPhoto(itemId: string): Item {
    this.require(itemId);
    const old = (this.db.prepare('SELECT photo_file FROM items WHERE item_id = ?').get(itemId) as { photo_file: string | null })
      .photo_file;
    this.db
      .prepare('UPDATE items SET photo_file = NULL, photo_source_id = NULL, photo_box = NULL, updated_at = ? WHERE item_id = ?')
      .run(new Date().toISOString(), itemId);
    if (old) fs.rmSync(path.join(photosDir(), old), { force: true });
    return this.require(itemId);
  }

  require(itemId: string): Item {
    const item = this.get(itemId);
    if (!item || !item.active) {
      throw kitchenError(ErrorCode.NOT_FOUND, 'Item not found', {
        details: { item_id: itemId },
        recoverable: true,
        suggested_actions: ['Call kitchen_item_search to find the item_id'],
      });
    }
    return item;
  }

  history(itemId: string): ItemEvent[] {
    return this.db
      .prepare('SELECT * FROM item_events WHERE item_id = ? ORDER BY created_at, rowid')
      .all(itemId) as ItemEvent[];
  }

  add(input: AddItemInput): Item {
    const name = input.name.trim();
    if (!name) throw kitchenError(ErrorCode.MISSING_REQUIRED_FIELD, 'Item name is required');
    if (input.location_id) this.locations.require(input.location_id);
    if (input.quantity !== undefined && !(input.quantity >= 0)) {
      throw kitchenError(ErrorCode.INVALID_ARGUMENT, 'Quantity must be 0 or more');
    }

    const id = generateId('item');
    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO items (item_id, household_id, name, category, description, quantity, unit, location_id, tags, notes, active, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          id,
          input.household_id,
          name,
          input.category?.trim().toLowerCase() || null,
          input.description ?? null,
          input.quantity ?? 1,
          input.unit ?? 'piece',
          input.location_id ?? null,
          JSON.stringify(cleanTags(input.tags)),
          input.notes ?? null,
          now,
          now,
        );
      this.event(id, 'added', null, input.location_id ?? null);
    })();
    return this.get(id)!;
  }

  /** Add many items at once (all or nothing). */
  addMany(inputs: AddItemInput[]): Item[] {
    return this.db.transaction(() => inputs.map((i) => this.add(i)))();
  }

  update(itemId: string, input: UpdateItemInput): Item {
    const item = this.require(itemId);
    if (input.quantity !== undefined && !(input.quantity >= 0)) {
      throw kitchenError(ErrorCode.INVALID_ARGUMENT, 'Quantity must be 0 or more');
    }
    const name = input.name !== undefined ? input.name.trim() : item.name;
    if (!name) throw kitchenError(ErrorCode.MISSING_REQUIRED_FIELD, 'Item name cannot be empty');

    const changed = Object.keys(input).filter((k) => (input as Record<string, unknown>)[k] !== undefined);
    this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE items SET name = ?, category = ?, description = ?, quantity = ?, unit = ?, tags = ?, notes = ?, updated_at = ?
           WHERE item_id = ?`,
        )
        .run(
          name,
          input.category !== undefined ? input.category?.trim().toLowerCase() || null : item.category,
          input.description !== undefined ? input.description : item.description,
          input.quantity ?? item.quantity,
          input.unit ?? item.unit,
          JSON.stringify(input.tags !== undefined ? cleanTags(input.tags) : item.tags),
          input.notes !== undefined ? input.notes : item.notes,
          new Date().toISOString(),
          itemId,
        );
      this.event(itemId, 'updated', null, null, `changed: ${changed.join(', ')}`);
    })();
    return this.get(itemId)!;
  }

  move(itemId: string, toLocationId: string | null, note?: string): Item {
    const item = this.require(itemId);
    if (toLocationId) this.locations.require(toLocationId);
    if (item.location_id === toLocationId) return item;
    this.db.transaction(() => {
      this.db
        .prepare('UPDATE items SET location_id = ?, updated_at = ? WHERE item_id = ?')
        .run(toLocationId, new Date().toISOString(), itemId);
      this.event(itemId, 'moved', item.location_id, toLocationId, note);
    })();
    return this.get(itemId)!;
  }

  /** Soft-remove (thrown away, given away, used up). History is kept. */
  remove(itemId: string, reason?: string): Item {
    const item = this.require(itemId);
    this.db.transaction(() => {
      this.db
        .prepare('UPDATE items SET active = 0, updated_at = ? WHERE item_id = ?')
        .run(new Date().toISOString(), itemId);
      this.event(itemId, 'removed', item.location_id, null, reason);
    })();
    return this.get(itemId)!;
  }

  /** All location ids at and below the given one. */
  private subtreeIds(locationId: string): string[] {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE sub(id) AS (
           SELECT ? UNION ALL
           SELECT l.location_id FROM locations l JOIN sub ON l.parent_location_id = sub.id WHERE l.active = 1
         ) SELECT id FROM sub`,
      )
      .all(locationId) as { id: string }[];
    return rows.map((r) => r.id);
  }

  list(householdId: string, opts?: { location_id?: string; include_sublocations?: boolean; category?: string; unplaced?: boolean; limit?: number }): Item[] {
    const where = ['household_id = ?', 'active = 1'];
    const params: unknown[] = [householdId];
    if (opts?.unplaced) {
      where.push('location_id IS NULL');
    } else if (opts?.location_id) {
      const ids = opts.include_sublocations ? this.subtreeIds(opts.location_id) : [opts.location_id];
      where.push(`location_id IN (${ids.map(() => '?').join(',')})`);
      params.push(...ids);
    }
    if (opts?.category) {
      where.push('category = ?');
      params.push(opts.category.trim().toLowerCase());
    }
    params.push(opts?.limit ?? 500);
    const rows = this.db
      .prepare(`SELECT * FROM items WHERE ${where.join(' AND ')} ORDER BY name COLLATE NOCASE LIMIT ?`)
      .all(...params) as ItemRow[];
    return rows.map((r) => this.toItem(r));
  }

  /**
   * "Where is the blue screwdriver?" Filler words are dropped. Items matching every
   * remaining word (in name, description, category, tags, notes or location name) come
   * first; if none match all, items matching the most words are returned instead.
   */
  search(householdId: string, query: string, limit = 50): { items: Item[]; match: 'all_words' | 'partial' | 'none' } {
    const words = queryWords(query);
    if (words.length === 0) return { items: [], match: 'none' };
    const field = `lower(i.name || ' ' || coalesce(i.description,'') || ' ' || coalesce(i.category,'') || ' ' || i.tags || ' ' || coalesce(i.notes,'') || ' ' || coalesce(l.name,''))`;
    const score = words.map(() => `(${field} LIKE ?)`).join(' + ');
    const nameScore = words.map(() => `(lower(i.name) LIKE ?)`).join(' + ');
    const likes = words.map((w) => `%${w}%`);
    const rows = this.db
      .prepare(
        `SELECT i.*, (${score}) AS hits, (${nameScore}) AS name_hits FROM items i
         LEFT JOIN locations l ON l.location_id = i.location_id
         WHERE i.household_id = ? AND i.active = 1
         ORDER BY hits DESC, name_hits DESC, i.name COLLATE NOCASE`,
      )
      .all(...likes, ...likes, householdId) as (ItemRow & { hits: number; name_hits: number })[];
    const all = rows.filter((r) => r.hits === words.length);
    if (all.length > 0) {
      return { items: all.slice(0, limit).map(({ hits: _h, name_hits: _n, ...r }) => this.toItem(r)), match: 'all_words' };
    }
    const partial = rows.filter((r) => r.name_hits > 0 || r.hits >= Math.ceil(words.length / 2));
    return {
      items: partial.slice(0, Math.min(limit, 10)).map(({ hits: _h, name_hits: _n, ...r }) => this.toItem(r)),
      match: partial.length ? 'partial' : 'none',
    };
  }

  /** Food lots whose label matches, so "where is the rice" also finds kitchen stock. */
  searchFood(householdId: string, query: string, limit = 20): FoodLotHit[] {
    const words = queryWords(query);
    if (words.length === 0) return [];
    const rows = this.db
      .prepare(
        `SELECT inventory_lot_id, display_label, quantity_value, quantity_unit, location_id FROM inventory_lots
         WHERE household_id = ? AND quantity_value > 0 AND state NOT IN ('consumed','discarded','spoiled')
         AND ${words.map(() => 'lower(display_label) LIKE ?').join(' AND ')} LIMIT ?`,
      )
      .all(householdId, ...words.map((w) => `%${w}%`), limit) as Omit<FoodLotHit, 'location_path'>[];
    return rows.map((r) => ({ ...r, location_path: r.location_id ? this.locations.pathString(r.location_id) : null }));
  }

  categories(householdId: string): { category: string; count: number }[] {
    return this.db
      .prepare(
        `SELECT category, COUNT(*) count FROM items WHERE household_id = ? AND active = 1 AND category IS NOT NULL
         GROUP BY category ORDER BY count DESC, category`,
      )
      .all(householdId) as { category: string; count: number }[];
  }
}
