import { z } from 'zod';
import type { ServerContext } from '../create-server.js';
import { LocationService } from '../../domain/locations/service.js';
import { PhotoService } from '../../domain/photos/service.js';
import { ItemService } from '../../domain/items/service.js';
import { success } from '../../shared/response.js';
import { kitchenError, ErrorCode } from '../../shared/errors/catalogue.js';
import { toolHandler } from './handler.js';

export const LocationTypeSchema = z.enum([
  'floor', 'room', 'shelf', 'drawer', 'cabinet', 'door', 'counter', 'bin', 'container', 'other',
]);

export const StorageEnvironmentSchema = z.enum([
  'ambient', 'cool_dry', 'refrigerated', 'frozen', 'heated', 'temporary', 'unknown',
]);

const DEFAULT_HOUSEHOLD = 'hh_default';

/** A location with its breadcrumb, photos, items and child locations. */
export function locationContents(ctx: ServerContext, locationId: string) {
  const locations = new LocationService(ctx.db);
  const location = locations.require(locationId);
  return {
    location,
    path: locations.pathString(locationId),
    photos: new PhotoService(ctx.db).listForLocation(locationId),
    items: new ItemService(ctx.db).list(location.household_id, { location_id: locationId }),
    child_locations: locations.list(location.household_id, locationId),
  };
}

export function registerLocationTools(ctx: ServerContext): void {
  const { mcpServer, db } = ctx;
  const service = new LocationService(db);

  mcpServer.tool(
    'kitchen_location_list',
    'List locations (floors, rooms, cabinets, drawers, shelves...), optionally only the children of one location',
    {
      parent_location_id: z.string().optional().describe('Only list children of this location'),
    },
    async (args) => toolHandler(() => {
      const locations = service
        .list(DEFAULT_HOUSEHOLD, args.parent_location_id)
        .map((l) => ({ ...l, path: service.pathString(l.location_id) }));
      return success('LOCATIONS_LISTED', { locations, count: locations.length });
    }),
  );

  mcpServer.tool(
    'kitchen_location_tree',
    'The whole house as a tree: floors > rooms > drawers (cabinets/shelves may sit in between). Use it to pick a location_id or a parent.',
    {},
    async () => toolHandler(() => {
      const tree = service.getTree(DEFAULT_HOUSEHOLD);
      return success('LOCATION_TREE', { tree });
    }),
  );

  mcpServer.tool(
    'kitchen_location_find',
    'Find locations by name (partial, case-insensitive), e.g. "hall drawer"',
    {
      name: z.string().describe('Name or part of the name'),
    },
    async (args) => toolHandler(() => {
      const locations = service
        .findByName(DEFAULT_HOUSEHOLD, args.name)
        .map((l) => ({ ...l, path: service.pathString(l.location_id) }));
      return success('LOCATIONS_FOUND', { locations, count: locations.length });
    }),
  );

  mcpServer.tool(
    'kitchen_location_get',
    'Get a location with its path, description, photos, the items kept in it and its child locations',
    {
      location_id: z.string().describe('Location ID'),
    },
    async (args) => toolHandler(() => success('LOCATION_RETRIEVED', locationContents(ctx, args.location_id))),
  );

  mcpServer.tool(
    'kitchen_location_create',
    'Create a location. The house is floors > rooms > drawers: a floor has no parent, a room\'s parent is a floor, a drawer\'s parent is a room (or a cabinet in it). Names are the user\'s own.',
    {
      name: z.string().describe('Location name, e.g. "Top drawer"'),
      description: z.string().optional().describe('Where exactly it is, e.g. "left of the sink, under the counter"'),
      parent_location_id: z.string().optional().describe('Parent location ID for nesting'),
      location_type: LocationTypeSchema.describe('Type of location'),
      storage_environment: StorageEnvironmentSchema.optional().describe('Storage environment (default: ambient)'),
      temperature_min_c: z.number().optional().describe('Minimum temperature in Celsius'),
      temperature_max_c: z.number().optional().describe('Maximum temperature in Celsius'),
      position_order: z.number().optional().describe('Sort order (default: 0). For floors use the level: 0 ground, 1 first, -1 basement'),
    },
    async (args) => toolHandler(() => {
      const location = service.create({
        household_id: DEFAULT_HOUSEHOLD,
        parent_location_id: args.parent_location_id,
        name: args.name,
        description: args.description,
        location_type: args.location_type,
        storage_environment: args.storage_environment ?? 'ambient',
        temperature_min_c: args.temperature_min_c,
        temperature_max_c: args.temperature_max_c,
        position_order: args.position_order,
      });
      return success('LOCATION_CREATED', { location, path: service.pathString(location.location_id) });
    }),
  );

  mcpServer.tool(
    'kitchen_location_update',
    'Rename a location, change its description or type, or move it under another parent',
    {
      location_id: z.string().describe('Location ID'),
      name: z.string().optional().describe('New name'),
      description: z.string().optional().describe('New description (empty string clears it)'),
      parent_location_id: z.string().optional().describe('New parent location ID ("" makes it top-level)'),
      location_type: LocationTypeSchema.optional().describe('New type'),
      storage_environment: StorageEnvironmentSchema.optional().describe('New storage environment'),
      position_order: z.number().optional().describe('New sort order'),
    },
    async (args) => toolHandler(() => {
      const location = service.update(args.location_id, {
        name: args.name,
        description: args.description === undefined ? undefined : args.description || null,
        parent_location_id: args.parent_location_id === undefined ? undefined : args.parent_location_id || null,
        location_type: args.location_type,
        storage_environment: args.storage_environment,
        position_order: args.position_order,
      });
      return success('LOCATION_UPDATED', { location, path: service.pathString(location.location_id) });
    }),
  );

  mcpServer.tool(
    'kitchen_location_archive',
    'Remove an empty location. Refused while it still holds items, food or child locations.',
    {
      location_id: z.string().describe('Location ID'),
    },
    async (args) => toolHandler(() => {
      const location = service.archive(args.location_id);
      return success('LOCATION_ARCHIVED', { location });
    }),
  );
}

/** Resolve a location from an id or a name; errors if the name matches several. */
export function resolveLocation(ctx: ServerContext, id?: string, name?: string): string | undefined {
  const service = new LocationService(ctx.db);
  if (id) return service.require(id).location_id;
  if (!name) return undefined;
  const found = service.findByName(DEFAULT_HOUSEHOLD, name);
  const exact = found.filter((l) => l.name.toLowerCase() === name.trim().toLowerCase());
  const pick = exact.length === 1 ? exact : found;
  if (pick.length === 1) return pick[0].location_id;
  if (pick.length === 0) {
    throw kitchenError(ErrorCode.UNKNOWN_LOCATION, `No location named "${name}"`, {
      recoverable: true,
      suggested_actions: ['Call kitchen_location_tree, or create it with kitchen_location_create'],
    });
  }
  throw kitchenError(ErrorCode.AMBIGUOUS_MATCH, `Several locations match "${name}"`, {
    details: { candidates: pick.map((l) => ({ location_id: l.location_id, path: service.pathString(l.location_id) })) },
    recoverable: true,
    suggested_actions: ['Ask the user which one, then pass its location_id'],
  });
}
