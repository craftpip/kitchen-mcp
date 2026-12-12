import type Database from 'better-sqlite3';

/**
 * Home inventory: any household item (tools, chargers, medicines, documents...)
 * kept in a location (room > cabinet > drawer), plus photos of locations.
 * Food stays in inventory_lots; this is for everything else.
 */
export const migration009 = {
  version: 9,
  name: '009_home_items',

  up(db: Database.Database): void {
    db.exec(`
      ALTER TABLE locations ADD COLUMN description TEXT;

      CREATE TABLE IF NOT EXISTS location_photos (
        photo_id TEXT PRIMARY KEY,
        location_id TEXT NOT NULL REFERENCES locations(location_id),
        file_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        caption TEXT,
        is_primary INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_location_photos_location
        ON location_photos(location_id);

      CREATE TABLE IF NOT EXISTS items (
        item_id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL REFERENCES households(household_id),
        name TEXT NOT NULL,
        category TEXT,
        description TEXT,
        quantity REAL NOT NULL DEFAULT 1,
        unit TEXT NOT NULL DEFAULT 'piece',
        location_id TEXT REFERENCES locations(location_id),
        tags TEXT NOT NULL DEFAULT '[]',
        notes TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_items_household ON items(household_id);
      CREATE INDEX IF NOT EXISTS idx_items_location ON items(location_id);
      CREATE INDEX IF NOT EXISTS idx_items_name ON items(name);

      -- Where an item has been: added, moved, updated, removed
      CREATE TABLE IF NOT EXISTS item_events (
        event_id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES items(item_id),
        event_type TEXT NOT NULL,
        from_location_id TEXT,
        to_location_id TEXT,
        note TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_item_events_item ON item_events(item_id);
    `);
  },

  down(db: Database.Database): void {
    db.exec(`
      DROP TABLE IF EXISTS item_events;
      DROP TABLE IF EXISTS items;
      DROP TABLE IF EXISTS location_photos;
      ALTER TABLE locations DROP COLUMN description;
    `);
  },
};
