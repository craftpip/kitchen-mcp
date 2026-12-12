/**
 * Demo home inventory: floors > rooms > drawers with items.
 *
 *   npx tsx src/scripts/demo-data.ts           add demo data (skips if already there)
 *   npx tsx src/scripts/demo-data.ts --remove  remove it again
 *
 * In Docker: docker exec kitchen-mcp npx tsx src/scripts/demo-data.ts [--remove]
 *
 * Demo items carry the tag "demo"; demo locations end their description with "(demo)".
 * Removal only touches those, so real data is never affected.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createDatabase, closeDatabase } from '../infrastructure/database/connection.js';
import { runMigrations } from '../infrastructure/database/migrate.js';
import { LocationService } from '../domain/locations/service.js';
import { ItemService } from '../domain/items/service.js';
import { photosDir } from '../domain/photos/service.js';
import type { LocationType } from '../domain/locations/types.js';

const HH = 'hh_default';
const MARK = ' (demo)';

interface DemoItem {
  name: string;
  description?: string;
  category?: string;
  quantity?: number;
  unit?: string;
  tags?: string[];
  notes?: string;
}
interface DemoPlace {
  name: string;
  type: LocationType;
  description: string;
  order?: number;
  items?: DemoItem[];
  children?: DemoPlace[];
}

const HOUSE: DemoPlace[] = [
  {
    name: 'Ground floor', type: 'floor', order: 0, description: 'Entrance level',
    children: [
      {
        name: 'Hall', type: 'room', description: 'Front door, staircase on the left',
        children: [
          {
            name: 'Hall cabinet', type: 'cabinet', description: 'Tall wooden cabinet next to the staircase',
            children: [
              {
                name: 'Tool drawer', type: 'drawer', description: 'Hall cabinet, second drawer from the top',
                items: [
                  { name: 'Screwdriver', description: 'blue handle, flat head', category: 'tools' },
                  { name: 'Screwdriver', description: 'red handle, philips head, small', category: 'tools' },
                  { name: 'Hammer', description: 'wooden handle', category: 'tools' },
                  { name: 'Measuring tape', description: 'yellow, 5 m, Stanley', category: 'tools' },
                  { name: 'Allen key set', description: 'black pouch, 9 pieces', category: 'tools' },
                  { name: 'Insulation tape', description: 'black and red rolls', category: 'tools', quantity: 2, unit: 'roll' },
                ],
              },
              {
                name: 'Battery & cable drawer', type: 'drawer', description: 'Hall cabinet, bottom drawer',
                items: [
                  { name: 'AA batteries', description: 'Duracell', category: 'electronics', quantity: 8, tags: ['battery'] },
                  { name: 'AAA batteries', description: 'Eveready', category: 'electronics', quantity: 4, tags: ['battery'] },
                  { name: 'USB-C cable', description: 'white, 1 m', category: 'electronics', quantity: 2, tags: ['charger'] },
                  { name: 'HDMI cable', description: 'black, 2 m', category: 'electronics' },
                  { name: 'Extension board', description: '4 sockets, white', category: 'electronics' },
                ],
              },
            ],
          },
          {
            name: 'Shoe rack', type: 'shelf', description: 'By the front door',
            items: [
              { name: 'Umbrella', description: 'black, foldable', category: 'household' },
              { name: 'Shoe polish', description: 'black, Cherry Blossom', category: 'cleaning' },
            ],
          },
        ],
      },
      {
        name: 'Kitchen', type: 'room', description: 'Back of the house, next to the dining area',
        children: [
          {
            name: 'Drawer under the sink', type: 'drawer', description: 'Right of the sink, top drawer',
            items: [
              { name: 'Scissors', description: 'orange handle, kitchen', category: 'household' },
              { name: 'Matchbox', category: 'household', quantity: 3 },
              { name: 'Rubber bands', category: 'household', quantity: 1, unit: 'pack' },
              { name: 'Candles', description: 'white, for power cuts', category: 'household', quantity: 6 },
            ],
          },
        ],
      },
      {
        name: 'Living room', type: 'room', description: 'Front room with the TV',
        children: [
          {
            name: 'TV unit drawer', type: 'drawer', description: 'Under the TV, left drawer',
            items: [
              { name: 'TV remote', description: 'Samsung, spare', category: 'electronics', tags: ['remote'] },
              { name: 'AC remote', description: 'Daikin, white', category: 'electronics', tags: ['remote'] },
              { name: 'Wi-Fi router box', description: 'with the password card inside', category: 'electronics', notes: 'Keep the box for warranty' },
            ],
          },
        ],
      },
    ],
  },
  {
    name: 'First floor', type: 'floor', order: 1, description: 'Upstairs',
    children: [
      {
        name: 'Bedroom', type: 'room', description: 'Main bedroom, facing the road',
        children: [
          {
            name: 'Bedside drawer', type: 'drawer', description: 'Left side of the bed',
            items: [
              { name: 'Phone charger', description: 'white, 25 W, Samsung', category: 'electronics', tags: ['charger'] },
              { name: 'Earphones', description: 'black, wired', category: 'electronics' },
              { name: 'Reading glasses', description: 'brown case', category: 'personal' },
            ],
          },
          {
            name: 'Wardrobe top shelf', type: 'shelf', description: 'Left wardrobe door, top shelf',
            items: [
              { name: 'Winter blanket', description: 'grey', category: 'household' },
              { name: 'Suitcase lock', description: 'number lock, 3 digits', category: 'travel', notes: 'Code is the house number' },
            ],
          },
        ],
      },
      {
        name: 'Study', type: 'room', description: 'Small room next to the bedroom',
        children: [
          {
            name: 'Desk drawer', type: 'drawer', description: 'Study desk, right drawer',
            items: [
              { name: 'Stapler', description: 'blue, Kangaro', category: 'stationery' },
              { name: 'Pens', description: 'blue ink', category: 'stationery', quantity: 10 },
              { name: 'Pen drive', description: 'SanDisk 64 GB, red', category: 'electronics', tags: ['usb'] },
              { name: 'Spare keys', description: 'scooter and main door, red keyring', category: 'keys' },
            ],
          },
          {
            name: 'Document box', type: 'container', description: 'Blue file box on the study shelf',
            items: [
              { name: 'Passport', category: 'documents' },
              { name: 'Property papers', description: 'green folder', category: 'documents' },
              { name: 'Appliance warranty cards', description: 'fridge, washing machine, AC', category: 'documents' },
            ],
          },
        ],
      },
      {
        name: 'Bathroom', type: 'room', description: 'Upstairs bathroom',
        children: [
          {
            name: 'Medicine cabinet', type: 'cabinet', description: 'Mirror cabinet above the basin',
            items: [
              { name: 'Paracetamol', description: 'Crocin 500 mg strips', category: 'medicine', quantity: 2, unit: 'strip' },
              { name: 'Band-aids', category: 'medicine', quantity: 1, unit: 'box' },
              { name: 'Thermometer', description: 'digital, white', category: 'medicine' },
              { name: 'Antiseptic liquid', description: 'Dettol', category: 'medicine' },
            ],
          },
        ],
      },
    ],
  },
];

function add(db: ReturnType<typeof createDatabase>): void {
  const locations = new LocationService(db);
  const items = new ItemService(db);
  const existing = (db.prepare("SELECT COUNT(*) c FROM locations WHERE active = 1 AND description LIKE '%(demo)'").get() as { c: number }).c;
  if (existing > 0) {
    console.log('Demo data is already there. Run with --remove first to recreate it.');
    return;
  }
  let nPlaces = 0;
  let nItems = 0;
  const walk = (places: DemoPlace[], parent?: string) => {
    places.forEach((p, i) => {
      const loc = locations.create({
        household_id: HH,
        name: p.name,
        description: p.description + MARK,
        location_type: p.type,
        storage_environment: 'ambient',
        parent_location_id: parent,
        position_order: p.order ?? i,
      });
      nPlaces++;
      for (const it of p.items ?? []) {
        items.add({ ...it, household_id: HH, location_id: loc.location_id, tags: [...(it.tags ?? []), 'demo'] });
        nItems++;
      }
      walk(p.children ?? [], loc.location_id);
    });
  };
  db.transaction(() => {
    walk(HOUSE);
    // One item that was taken out and not put back, and one that was moved, to show history.
    const tape = items.search(HH, 'measuring tape').items[0];
    items.move(tape.item_id, null, 'taken out');
    const charger = items.search(HH, 'phone charger').items[0];
    const desk = locations.findByName(HH, 'Desk drawer')[0];
    const bedside = locations.findByName(HH, 'Bedside drawer')[0];
    items.move(charger.item_id, desk.location_id, 'charging phone in the study');
    items.move(charger.item_id, bedside.location_id);
  })();
  console.log(`Added ${nPlaces} demo places and ${nItems} demo items.`);
}

function remove(db: ReturnType<typeof createDatabase>): void {
  const out = db.transaction(() => {
    const itemIds = (db.prepare(`SELECT item_id FROM items WHERE tags LIKE '%"demo"%'`).all() as { item_id: string }[]).map((r) => r.item_id);
    for (const id of itemIds) {
      db.prepare('DELETE FROM item_events WHERE item_id = ?').run(id);
      db.prepare('DELETE FROM items WHERE item_id = ?').run(id);
    }
    const locIds = (db.prepare(`SELECT location_id FROM locations WHERE description LIKE '%(demo)'`).all() as { location_id: string }[]).map((r) => r.location_id);
    const files: string[] = [];
    for (const id of locIds) {
      for (const p of db.prepare('SELECT file_name FROM location_photos WHERE location_id = ?').all(id) as { file_name: string }[]) files.push(p.file_name);
      db.prepare('DELETE FROM location_photos WHERE location_id = ?').run(id);
    }
    // Anything real still pointing at a demo place loses that place rather than being deleted.
    for (const id of locIds) {
      db.prepare('UPDATE items SET location_id = NULL WHERE location_id = ?').run(id);
      db.prepare('UPDATE inventory_lots SET location_id = NULL WHERE location_id = ?').run(id);
      db.prepare('UPDATE locations SET parent_location_id = NULL WHERE parent_location_id = ?').run(id);
    }
    for (const id of locIds) db.prepare('DELETE FROM locations WHERE location_id = ?').run(id);
    return { items: itemIds.length, places: locIds.length, files };
  })();
  for (const f of out.files) fs.rmSync(path.join(photosDir(), f), { force: true });
  console.log(`Removed ${out.places} demo places and ${out.items} demo items.`);
}

const db = createDatabase();
try {
  runMigrations(db);
  if (process.argv.includes('--remove')) remove(db);
  else add(db);
} finally {
  closeDatabase(db);
}
