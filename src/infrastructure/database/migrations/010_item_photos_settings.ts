import type Database from 'better-sqlite3';

/**
 * Item photos (a crop of a drawer photo, or any picture of the item) and a
 * small key/value settings table (the dashboard's LLM connection).
 */
export const migration010 = {
  version: 10,
  name: '010_item_photos_settings',

  up(db: Database.Database): void {
    db.exec(`
      ALTER TABLE items ADD COLUMN photo_file TEXT;
      ALTER TABLE items ADD COLUMN photo_source_id TEXT;
      ALTER TABLE items ADD COLUMN photo_box TEXT;

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
  },

  down(db: Database.Database): void {
    db.exec(`
      DROP TABLE IF EXISTS app_settings;
      ALTER TABLE items DROP COLUMN photo_box;
      ALTER TABLE items DROP COLUMN photo_source_id;
      ALTER TABLE items DROP COLUMN photo_file;
    `);
  },
};
