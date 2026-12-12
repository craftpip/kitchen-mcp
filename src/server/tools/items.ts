import { z } from 'zod';
import type { ServerContext } from '../create-server.js';
import { LocationService } from '../../domain/locations/service.js';
import { ItemService } from '../../domain/items/service.js';
import { PhotoService, loadPhotoSource } from '../../domain/photos/service.js';
import { success } from '../../shared/response.js';
import { kitchenError, ErrorCode } from '../../shared/errors/catalogue.js';
import { toolHandler } from './handler.js';
import { LocationTypeSchema, locationContents, resolveLocation } from './locations.js';

const DEFAULT_HOUSEHOLD = 'hh_default';

const PhotoSourceShape = {
  file_path: z
    .string()
    .optional()
    .describe('Absolute path of the photo on the server (e.g. the image file the chat platform saved). Must be inside an allowed import folder.'),
  image_url: z.string().optional().describe('http(s) URL of the photo'),
  image_base64: z.string().optional().describe('Photo as base64 or a data: URL (only if you have the bytes)'),
};

const ItemShape = {
  name: z.string().describe('What it is, e.g. "Screwdriver"'),
  description: z.string().optional().describe('What tells it apart: colour, size, brand, e.g. "blue handle, flat head"'),
  category: z.string().optional().describe('e.g. tools, electronics, medicine, documents, stationery, cleaning'),
  quantity: z.number().optional().describe('How many (default 1)'),
  unit: z.string().optional().describe('Unit (default "piece"), e.g. pack, box, roll'),
  tags: z.array(z.string()).optional().describe('Extra search words, e.g. ["philips", "small"]'),
  notes: z.string().optional().describe('Anything else worth remembering'),
};

export function registerItemTools(ctx: ServerContext): void {
  const { mcpServer, db } = ctx;
  const items = new ItemService(db);
  const photos = new PhotoService(db);
  const locations = new LocationService(db);

  mcpServer.tool(
    'kitchen_storage_catalog',
    'Catalog a drawer/shelf/box in one go: use an existing location or create a new one, attach its photo, and add the items in it. ' +
      'Use this when the user sends a photo of a drawer and says what it is, where it is and what is inside. Nothing is saved if any part fails.',
    {
      location_id: z.string().optional().describe('Existing location to catalog'),
      new_location: z
        .object({
          name: z.string().describe('e.g. "Tool drawer"'),
          description: z.string().optional().describe('Where it is, e.g. "hall cabinet, second from top"'),
          parent_location_id: z.string().optional().describe('Room (or cabinet) it is in; the room sits on a floor'),
          location_type: LocationTypeSchema.optional().describe('Default: drawer'),
        })
        .optional()
        .describe('Create this location instead of using location_id'),
      ...PhotoSourceShape,
      photo_caption: z.string().optional().describe('Caption for the photo'),
      items: z.array(z.object(ItemShape)).optional().describe('Items kept in it'),
    },
    async (args) => toolHandler(async () => {
      if (!!args.location_id === !!args.new_location) {
        throw kitchenError(ErrorCode.INVALID_ARGUMENT, 'Give exactly one of location_id or new_location', { recoverable: true });
      }
      const hasPhoto = !!(args.file_path || args.image_url || args.image_base64);
      // Fetch the photo before writing anything, so a bad photo leaves no half-made drawer.
      const photoBytes = hasPhoto ? await loadPhotoSource(args) : undefined;

      let locationId = args.location_id;
      let created = false;
      const added = db.transaction(() => {
        if (locationId) {
          locations.require(locationId);
        } else {
          const nl = args.new_location!;
          locationId = locations.create({
            household_id: DEFAULT_HOUSEHOLD,
            name: nl.name,
            description: nl.description,
            parent_location_id: nl.parent_location_id,
            location_type: nl.location_type ?? 'drawer',
            storage_environment: 'ambient',
          }).location_id;
          created = true;
        }
        const list = items.addMany((args.items ?? []).map((i) => ({ ...i, household_id: DEFAULT_HOUSEHOLD, location_id: locationId })));
        if (photoBytes) photos.save(locationId, photoBytes, { caption: args.photo_caption, make_primary: true });
        return list;
      })();

      return success('STORAGE_CATALOGED', {
        location_created: created,
        items_added: added.length,
        ...locationContents(ctx, locationId!),
      });
    }),
  );

  mcpServer.tool(
    'kitchen_location_photo_add',
    'Attach a photo to a location (drawer, shelf, cabinet...). The newest photo becomes the main one unless make_primary is false.',
    {
      location_id: z.string().describe('Location ID'),
      ...PhotoSourceShape,
      caption: z.string().optional().describe('Caption'),
      make_primary: z.boolean().optional().describe('Show this as the main photo (default: true)'),
    },
    async (args) => toolHandler(async () => {
      locations.require(args.location_id);
      const bytes = await loadPhotoSource(args);
      const photo = photos.save(args.location_id, bytes, { caption: args.caption, make_primary: args.make_primary ?? true });
      return success('LOCATION_PHOTO_ADDED', { photo });
    }),
  );

  mcpServer.tool(
    'kitchen_location_photo_delete',
    'Delete a location photo',
    { photo_id: z.string().describe('Photo ID') },
    async (args) => toolHandler(() => success('LOCATION_PHOTO_DELETED', { photo: photos.delete(args.photo_id) })),
  );

  mcpServer.tool(
    'kitchen_item_search',
    'Where is it? Find household items (and kitchen food stock) by words like "blue screwdriver". ' +
      'Returns each item with its location path. match="partial" means no item matched every word: offer the closest ones.',
    {
      query: z.string().describe('What the user is looking for, e.g. "blue screwdriver"'),
      limit: z.number().optional().describe('Max results (default 20)'),
    },
    async (args) => toolHandler(() => {
      const { items: found, match } = items.search(DEFAULT_HOUSEHOLD, args.query, args.limit ?? 20);
      const food = items.searchFood(DEFAULT_HOUSEHOLD, args.query, 10);
      return success('ITEMS_SEARCHED', { match, items: found, count: found.length, food_lots: food });
    }),
  );

  mcpServer.tool(
    'kitchen_item_add',
    'Add one household item and say where it is kept (location_id or location_name)',
    {
      ...ItemShape,
      location_id: z.string().optional().describe('Where it is kept'),
      location_name: z.string().optional().describe('Or the location name, if unique'),
    },
    async (args) => toolHandler(() => {
      const { location_id: _id, location_name: _name, ...rest } = args;
      const locationId = resolveLocation(ctx, args.location_id, args.location_name);
      const item = items.add({ ...rest, household_id: DEFAULT_HOUSEHOLD, location_id: locationId });
      return success('ITEM_ADDED', { item });
    }),
  );

  mcpServer.tool(
    'kitchen_item_move',
    'The user put an item somewhere: record its new place. Use after "I kept it in ...". ' +
      'Give to_location_id or to_location_name; give neither with taken_out=true when the user took it and has not put it back yet.',
    {
      item_id: z.string().describe('Item ID (find it with kitchen_item_search)'),
      to_location_id: z.string().optional().describe('New location ID'),
      to_location_name: z.string().optional().describe('Or the new location name, if unique'),
      taken_out: z.boolean().optional().describe('Item was taken out and has no place right now'),
      note: z.string().optional().describe('Optional note, e.g. "lent to neighbour"'),
    },
    async (args) => toolHandler(() => {
      const to = resolveLocation(ctx, args.to_location_id, args.to_location_name);
      if (!to && !args.taken_out) {
        throw kitchenError(ErrorCode.INVALID_ARGUMENT, 'Say where it was put (to_location_id / to_location_name) or set taken_out', {
          recoverable: true,
        });
      }
      const before = items.require(args.item_id);
      const item = items.move(args.item_id, to ?? null, args.note ?? (args.taken_out ? 'taken out' : undefined));
      return success('ITEM_MOVED', { item, from: before.location_path, to: item.location_path });
    }),
  );

  mcpServer.tool(
    'kitchen_item_update',
    'Change an item\'s name, description, category, quantity, tags or notes',
    {
      item_id: z.string().describe('Item ID'),
      name: z.string().optional(),
      description: z.string().optional(),
      category: z.string().optional(),
      quantity: z.number().optional(),
      unit: z.string().optional(),
      tags: z.array(z.string()).optional().describe('Replaces all tags'),
      notes: z.string().optional(),
    },
    async (args) => toolHandler(() => {
      const { item_id, ...rest } = args;
      return success('ITEM_UPDATED', { item: items.update(item_id, rest) });
    }),
  );

  mcpServer.tool(
    'kitchen_item_remove',
    'Remove an item that is used up, thrown away or given away. Its history is kept.',
    {
      item_id: z.string().describe('Item ID'),
      reason: z.string().optional().describe('e.g. "broken, thrown away"'),
    },
    async (args) => toolHandler(() => success('ITEM_REMOVED', { item: items.remove(args.item_id, args.reason) })),
  );

  mcpServer.tool(
    'kitchen_item_get',
    'Get an item with its full history (added, moved, updated, removed)',
    { item_id: z.string().describe('Item ID') },
    async (args) => toolHandler(() => {
      const item = items.get(args.item_id);
      if (!item) throw kitchenError(ErrorCode.NOT_FOUND, 'Item not found', { details: { item_id: args.item_id } });
      const history = items.history(args.item_id).map((e) => ({
        ...e,
        from: e.from_location_id ? locations.pathString(e.from_location_id) : null,
        to: e.to_location_id ? locations.pathString(e.to_location_id) : null,
      }));
      return success('ITEM_RETRIEVED', { item, history });
    }),
  );

  mcpServer.tool(
    'kitchen_item_list',
    'List household items: in one location (optionally with everything inside it), by category, or those with no place (taken out)',
    {
      location_id: z.string().optional().describe('Only items in this location'),
      include_sublocations: z.boolean().optional().describe('Also items in drawers/shelves inside it (default: true)'),
      category: z.string().optional().describe('Only this category'),
      unplaced: z.boolean().optional().describe('Only items with no location (taken out)'),
      limit: z.number().optional().describe('Max results (default 500)'),
    },
    async (args) => toolHandler(() => {
      const list = items.list(DEFAULT_HOUSEHOLD, { ...args, include_sublocations: args.include_sublocations ?? true });
      return success('ITEMS_LISTED', { items: list, count: list.length, categories: items.categories(DEFAULT_HOUSEHOLD) });
    }),
  );
}
