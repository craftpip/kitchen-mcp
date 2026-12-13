import express, { type Express, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import { LocationService } from '../domain/locations/service.js';
import { ItemService } from '../domain/items/service.js';
import { PhotoService, photosDir, MAX_PHOTO_BYTES } from '../domain/photos/service.js';
import { LlmService } from '../domain/llm/service.js';
import { KitchenError, ErrorCode } from '../shared/errors/catalogue.js';
import type { LocationWithChildren } from '../domain/locations/types.js';

const HH = 'hh_default';
const here = path.dirname(fileURLToPath(import.meta.url));

interface TreeNode extends LocationWithChildren {
  item_count: number;
  total_item_count: number;
  photo_url: string | null;
  children: TreeNode[];
}

/**
 * Home inventory dashboard: a JSON API under /api, photos under /photos and the
 * single-page UI at /. Uses one shared database connection.
 */
export function mountDashboard(app: Express, db: Database.Database): void {
  const locations = new LocationService(db);
  const items = new ItemService(db);
  const photos = new PhotoService(db);
  const llm = new LlmService(db);

  const wrap =
    (fn: (req: Request, res: Response) => unknown) =>
    async (req: Request, res: Response): Promise<void> => {
      try {
        const out = await fn(req, res);
        if (!res.headersSent) res.json({ ok: true, data: out });
      } catch (err) {
        if (err instanceof KitchenError) {
          const status = err.code === ErrorCode.NOT_FOUND || err.code === ErrorCode.UNKNOWN_LOCATION ? 404 : 400;
          res.status(status).json({ ok: false, code: err.code, message: err.message, details: err.details });
        } else {
          res.status(500).json({ ok: false, code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err) });
        }
      }
    };

  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined);

  function contents(id: string) {
    const location = locations.require(id);
    return {
      location,
      path: locations.path(id).map((l) => ({ location_id: l.location_id, name: l.name })),
      photos: photos.listForLocation(id),
      items: items.list(HH, { location_id: id }),
      child_locations: locations.list(HH, id),
    };
  }

  function tree(): TreeNode[] {
    const counts = new Map(
      (db.prepare('SELECT location_id, COUNT(*) c FROM items WHERE active = 1 AND location_id IS NOT NULL GROUP BY location_id').all() as {
        location_id: string;
        c: number;
      }[]).map((r) => [r.location_id, r.c]),
    );
    const primary = new Map(
      (db.prepare('SELECT location_id, file_name FROM location_photos WHERE is_primary = 1').all() as {
        location_id: string;
        file_name: string;
      }[]).map((r) => [r.location_id, `/photos/${r.file_name}`]),
    );
    const decorate = (n: LocationWithChildren): TreeNode => {
      const children = n.children.map(decorate);
      const own = counts.get(n.location_id) ?? 0;
      return {
        ...n,
        children,
        item_count: own,
        total_item_count: own + children.reduce((s, c) => s + c.total_item_count, 0),
        photo_url: primary.get(n.location_id) ?? null,
      };
    };
    return locations.getTree(HH).map(decorate);
  }

  const api = express.Router();
  api.use(express.json({ limit: '20mb' }));

  api.get('/summary', wrap(() => {
    const one = (sql: string) => (db.prepare(sql).get() as { c: number }).c;
    return {
      locations: one("SELECT COUNT(*) c FROM locations WHERE active = 1 AND household_id = 'hh_default'"),
      items: one("SELECT COUNT(*) c FROM items WHERE active = 1 AND household_id = 'hh_default'"),
      unplaced: one("SELECT COUNT(*) c FROM items WHERE active = 1 AND location_id IS NULL AND household_id = 'hh_default'"),
      photos: one('SELECT COUNT(*) c FROM location_photos'),
      categories: items.categories(HH),
    };
  }));

  api.get('/tree', wrap(() => tree()));
  api.get('/locations/:id', wrap((req) => contents(req.params.id as string)));
  api.post('/locations', wrap((req) => {
    const b = req.body ?? {};
    const loc = locations.create({
      household_id: HH,
      name: String(b.name ?? '').trim() || (() => { throw new KitchenError({ code: ErrorCode.MISSING_REQUIRED_FIELD, message: 'Name is required' }); })(),
      description: str(b.description),
      parent_location_id: str(b.parent_location_id),
      location_type: b.location_type ?? 'drawer',
      storage_environment: b.storage_environment ?? 'ambient',
      position_order: typeof b.position_order === 'number' ? b.position_order : undefined,
    });
    return contents(loc.location_id);
  }));
  api.patch('/locations/:id', wrap((req) => {
    const b = req.body ?? {};
    locations.update(req.params.id as string, {
      name: str(b.name),
      description: b.description === undefined ? undefined : str(b.description) ?? null,
      parent_location_id: b.parent_location_id === undefined ? undefined : str(b.parent_location_id) ?? null,
      location_type: b.location_type,
      storage_environment: b.storage_environment,
      position_order: typeof b.position_order === 'number' ? b.position_order : undefined,
    });
    return contents(req.params.id as string);
  }));
  api.delete('/locations/:id', wrap((req) => locations.archive(req.params.id as string)));

  api.post(
    '/locations/:id/photos',
    express.raw({ type: () => true, limit: MAX_PHOTO_BYTES }),
    wrap((req) => {
      locations.require(req.params.id as string);
      const buf = req.body as Buffer;
      if (!Buffer.isBuffer(buf) || buf.length === 0) {
        throw new KitchenError({ code: ErrorCode.INVALID_ARGUMENT, message: 'Send the image as the request body' });
      }
      return photos.save(req.params.id as string, buf, { caption: str(req.query.caption), make_primary: true });
    }),
  );
  api.delete('/photos/:id', wrap((req) => photos.delete(req.params.id as string)));

  // AI model settings (any OpenAI-compatible API)
  api.get('/settings', wrap(() => ({ llm: llm.publicSettings() })));
  api.put('/settings/llm', wrap((req) => {
    const b = req.body ?? {};
    return llm.save({
      base_url: typeof b.base_url === 'string' ? b.base_url : undefined,
      model: typeof b.model === 'string' ? b.model : undefined,
      api_key: typeof b.api_key === 'string' ? b.api_key : undefined,
    });
  }));
  api.post('/settings/llm/models', wrap((req) => {
    const b = req.body ?? {};
    return llm.models({ base_url: str(b.base_url), api_key: typeof b.api_key === 'string' ? b.api_key : undefined });
  }));
  api.post('/settings/llm/test', wrap(() => llm.test()));

  // Find the items in a drawer photo. The browser sends a downscaled JPEG.
  api.post('/locations/:id/detect', wrap((req) => {
    const loc = locations.require(req.params.id as string);
    const b = req.body ?? {};
    if (typeof b.image !== 'string' || b.image.length < 100) {
      throw new KitchenError({ code: ErrorCode.INVALID_ARGUMENT, message: 'Send the photo as image (a data: URL)' });
    }
    return llm.detect({
      image: b.image,
      width: typeof b.width === 'number' ? b.width : undefined,
      height: typeof b.height === 'number' ? b.height : undefined,
      place_name: locations.pathString(loc.location_id),
      known_items: items.list(HH, { location_id: loc.location_id, include_sublocations: false }).map((i) => i.name),
    });
  }));

  // An item's own picture (a crop made in the browser, or any photo)
  api.post(
    '/items/:id/photo',
    express.raw({ type: () => true, limit: MAX_PHOTO_BYTES }),
    wrap((req) => {
      const buf = req.body as Buffer;
      if (!Buffer.isBuffer(buf) || buf.length === 0) {
        throw new KitchenError({ code: ErrorCode.INVALID_ARGUMENT, message: 'Send the image as the request body' });
      }
      const box = str(req.query.box)?.split(',').map(Number);
      return items.setPhoto(req.params.id as string, buf, {
        source_photo_id: str(req.query.source_photo_id),
        box: box && box.length === 4 && box.every(Number.isFinite) ? (box as [number, number, number, number]) : undefined,
      });
    }),
  );
  api.delete('/items/:id/photo', wrap((req) => items.clearPhoto(req.params.id as string)));

  api.get('/items', wrap((req) => {
    const q = str(req.query.q);
    if (q) {
      const r = items.search(HH, q, 100);
      return { ...r, food_lots: items.searchFood(HH, q, 20) };
    }
    return {
      items: items.list(HH, {
        location_id: str(req.query.location_id),
        include_sublocations: req.query.deep !== '0',
        category: str(req.query.category),
        unplaced: req.query.unplaced === '1',
        limit: req.query.all === '1' ? 100000 : undefined,
      }),
      match: 'all_words',
      food_lots: [],
    };
  }));
  api.get('/items/:id', wrap((req) => {
    const item = items.get(req.params.id as string);
    if (!item) throw new KitchenError({ code: ErrorCode.NOT_FOUND, message: 'Item not found' });
    const history = items.history(item.item_id).map((e) => ({
      ...e,
      from: e.from_location_id ? locations.pathString(e.from_location_id) : null,
      to: e.to_location_id ? locations.pathString(e.to_location_id) : null,
    }));
    return { item, history };
  }));
  api.post('/items', wrap((req) => {
    const b = req.body ?? {};
    return items.add({
      household_id: HH,
      name: String(b.name ?? ''),
      location_id: str(b.location_id),
      category: str(b.category),
      description: str(b.description),
      quantity: typeof b.quantity === 'number' ? b.quantity : undefined,
      unit: str(b.unit),
      tags: Array.isArray(b.tags) ? b.tags.map(String) : undefined,
      notes: str(b.notes),
    });
  }));
  api.patch('/items/:id', wrap((req) => {
    const b = req.body ?? {};
    const id = req.params.id as string;
    if ('location_id' in b) items.move(id, str(b.location_id) ?? null, str(b.note) ?? 'moved in dashboard');
    const fields = ['name', 'category', 'description', 'quantity', 'unit', 'tags', 'notes'];
    if (fields.some((f) => f in b)) {
      items.update(id, {
        name: b.name,
        category: 'category' in b ? str(b.category) ?? null : undefined,
        description: 'description' in b ? str(b.description) ?? null : undefined,
        quantity: typeof b.quantity === 'number' ? b.quantity : undefined,
        unit: str(b.unit),
        tags: Array.isArray(b.tags) ? b.tags.map(String) : undefined,
        notes: 'notes' in b ? str(b.notes) ?? null : undefined,
      });
    }
    return items.require(id);
  }));
  api.delete('/items/:id', wrap((req) => items.remove(req.params.id as string, str(req.query.reason))));

  app.use('/api', api);

  app.use('/photos', express.static(photosDir(), { maxAge: '30d', immutable: true, index: false }));

  const page = path.join(here, 'index.html');
  app.get(['/', '/dashboard'], (_req, res) => {
    res.type('html').send(fs.readFileSync(page, 'utf8'));
  });
}
