import type Database from 'better-sqlite3';
import { generateId } from '../../shared/ids.js';
import { kitchenError, ErrorCode } from '../../shared/errors/catalogue.js';
import type {
  Location,
  LocationWithChildren,
  CreateLocationInput,
  UpdateLocationInput,
  LocationType,
  StorageEnvironment,
} from './types.js';

interface LocationRow {
  location_id: string;
  household_id: string;
  parent_location_id: string | null;
  name: string;
  description: string | null;
  location_type: string;
  storage_environment: string;
  temperature_min_c: number | null;
  temperature_max_c: number | null;
  position_order: number;
  active: number;
  created_at: string;
  updated_at: string;
}

function rowToLocation(row: LocationRow): Location {
  return {
    ...row,
    description: row.description ?? null,
    location_type: row.location_type as LocationType,
    storage_environment: row.storage_environment as StorageEnvironment,
    active: row.active === 1,
  };
}

export class LocationService {
  constructor(private db: Database.Database) {}

  list(householdId: string, parentLocationId?: string): Location[] {
    if (parentLocationId !== undefined) {
      const rows = this.db
        .prepare(
          'SELECT * FROM locations WHERE household_id = ? AND parent_location_id = ? AND active = 1 ORDER BY position_order, name',
        )
        .all(householdId, parentLocationId) as LocationRow[];
      return rows.map(rowToLocation);
    }

    const rows = this.db
      .prepare(
        'SELECT * FROM locations WHERE household_id = ? AND active = 1 ORDER BY position_order, name',
      )
      .all(householdId) as LocationRow[];
    return rows.map(rowToLocation);
  }

  get(locationId: string): Location | undefined {
    const row = this.db
      .prepare('SELECT * FROM locations WHERE location_id = ?')
      .get(locationId) as LocationRow | undefined;
    return row ? rowToLocation(row) : undefined;
  }

  require(locationId: string): Location {
    const loc = this.get(locationId);
    if (!loc || !loc.active) {
      throw kitchenError(ErrorCode.UNKNOWN_LOCATION, 'Location not found', {
        details: { location_id: locationId },
        recoverable: true,
        suggested_actions: ['Call kitchen_location_tree or kitchen_location_find to get a valid location_id'],
      });
    }
    return loc;
  }

  /** Find active locations by name (case-insensitive, partial). */
  findByName(householdId: string, name: string): Location[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM locations WHERE household_id = ? AND active = 1 AND name LIKE ? COLLATE NOCASE
         ORDER BY (lower(name) = lower(?)) DESC, name`,
      )
      .all(householdId, `%${name}%`, name) as LocationRow[];
    return rows.map(rowToLocation);
  }

  /** Breadcrumb from the top-level location down to this one. */
  path(locationId: string): Location[] {
    const chain: Location[] = [];
    const seen = new Set<string>();
    let current = this.get(locationId);
    while (current && !seen.has(current.location_id)) {
      seen.add(current.location_id);
      chain.unshift(current);
      current = current.parent_location_id ? this.get(current.parent_location_id) : undefined;
    }
    return chain;
  }

  pathString(locationId: string): string {
    return this.path(locationId).map((l) => l.name).join(' › ');
  }

  getTree(householdId: string): LocationWithChildren[] {
    const all = this.list(householdId);
    return this.buildTree(all, null);
  }

  private buildTree(all: Location[], parentId: string | null): LocationWithChildren[] {
    return all
      .filter((loc) => loc.parent_location_id === parentId)
      .map((loc) => ({
        ...loc,
        children: this.buildTree(all, loc.location_id),
      }));
  }

  private checkParent(householdId: string, parentId: string): void {
    const parent = this.get(parentId);
    if (!parent || !parent.active) {
      throw kitchenError(ErrorCode.NOT_FOUND, 'Parent location not found', {
        details: { parent_location_id: parentId },
      });
    }
    if (parent.household_id !== householdId) {
      throw kitchenError(ErrorCode.INVALID_ARGUMENT, 'Parent location belongs to different household', {
        details: { parent_location_id: parentId },
      });
    }
  }

  create(input: CreateLocationInput): Location {
    if (input.parent_location_id) {
      this.checkParent(input.household_id, input.parent_location_id);
    }

    const id = generateId('loc');
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO locations (location_id, household_id, parent_location_id, name, description, location_type, storage_environment, temperature_min_c, temperature_max_c, position_order, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(
        id,
        input.household_id,
        input.parent_location_id ?? null,
        input.name,
        input.description ?? null,
        input.location_type,
        input.storage_environment,
        input.temperature_min_c ?? null,
        input.temperature_max_c ?? null,
        input.position_order ?? 0,
        now,
        now,
      );

    return this.get(id)!;
  }

  update(locationId: string, input: UpdateLocationInput): Location {
    const loc = this.require(locationId);

    if (input.parent_location_id) {
      if (input.parent_location_id === locationId) {
        throw kitchenError(ErrorCode.INVALID_ARGUMENT, 'A location cannot be its own parent');
      }
      this.checkParent(loc.household_id, input.parent_location_id);
      if (this.path(input.parent_location_id).some((l) => l.location_id === locationId)) {
        throw kitchenError(ErrorCode.INVALID_ARGUMENT, 'Cannot move a location inside its own child', {
          details: { location_id: locationId, parent_location_id: input.parent_location_id },
        });
      }
    }

    const next = {
      name: input.name ?? loc.name,
      description: input.description !== undefined ? input.description : loc.description,
      parent_location_id:
        input.parent_location_id !== undefined ? input.parent_location_id : loc.parent_location_id,
      location_type: input.location_type ?? loc.location_type,
      storage_environment: input.storage_environment ?? loc.storage_environment,
      position_order: input.position_order ?? loc.position_order,
    };

    this.db
      .prepare(
        `UPDATE locations SET name = ?, description = ?, parent_location_id = ?, location_type = ?,
         storage_environment = ?, position_order = ?, updated_at = ? WHERE location_id = ?`,
      )
      .run(
        next.name,
        next.description,
        next.parent_location_id,
        next.location_type,
        next.storage_environment,
        next.position_order,
        new Date().toISOString(),
        locationId,
      );

    return this.get(locationId)!;
  }

  /** Soft-delete. Refuses while the location still holds items, food lots or child locations. */
  archive(locationId: string): Location {
    this.require(locationId);
    const count = (sql: string) => (this.db.prepare(sql).get(locationId) as { c: number }).c;
    const children = count('SELECT COUNT(*) c FROM locations WHERE parent_location_id = ? AND active = 1');
    const items = count('SELECT COUNT(*) c FROM items WHERE location_id = ? AND active = 1');
    const lots = count(
      "SELECT COUNT(*) c FROM inventory_lots WHERE location_id = ? AND quantity_value > 0 AND state NOT IN ('consumed','discarded')",
    );
    if (children + items + lots > 0) {
      throw kitchenError(ErrorCode.INVENTORY_STATE_CONFLICT, 'Location is not empty', {
        details: { location_id: locationId, child_locations: children, items, food_lots: lots },
        recoverable: true,
        suggested_actions: ['Move or remove its items and child locations first'],
      });
    }
    this.db
      .prepare('UPDATE locations SET active = 0, updated_at = ? WHERE location_id = ?')
      .run(new Date().toISOString(), locationId);
    return this.get(locationId)!;
  }
}
