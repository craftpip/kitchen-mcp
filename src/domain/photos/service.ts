import type Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { generateId } from '../../shared/ids.js';
import { kitchenError, ErrorCode } from '../../shared/errors/catalogue.js';

export const MAX_PHOTO_BYTES = 25 * 1024 * 1024;

export interface LocationPhoto {
  photo_id: string;
  location_id: string;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  caption: string | null;
  is_primary: boolean;
  created_at: string;
  url: string;
}

interface PhotoRow extends Omit<LocationPhoto, 'is_primary' | 'url'> {
  is_primary: number;
}

export interface PhotoSource {
  /** Absolute path on the server, inside one of KITCHEN_PHOTO_IMPORT_DIRS */
  file_path?: string;
  /** http(s) URL to download */
  image_url?: string;
  /** Raw base64 or a data: URL */
  image_base64?: string;
}

export function photosDir(): string {
  const dir = path.join(process.env.KITCHEN_DATA_DIR ?? process.cwd(), 'data', 'photos');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Directories the server may import photos from (colon-separated env var). */
export function importDirs(): string[] {
  return (process.env.KITCHEN_PHOTO_IMPORT_DIRS ?? '')
    .split(':')
    .map((d) => d.trim())
    .filter(Boolean)
    .map((d) => path.resolve(d));
}

/** Identify an image by its magic bytes. Returns [mime, extension] or undefined. */
export function sniffImage(buf: Buffer): [string, string] | undefined {
  if (buf.length < 12) return undefined;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return ['image/jpeg', 'jpg'];
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return ['image/png', 'png'];
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return ['image/webp', 'webp'];
  if (buf.toString('ascii', 0, 4) === 'GIF8') return ['image/gif', 'gif'];
  const brand = buf.toString('ascii', 4, 12);
  if (brand.startsWith('ftyp') && /heic|heix|mif1|msf1|heim|heis/.test(buf.toString('ascii', 8, 12))) {
    return ['image/heic', 'heic'];
  }
  if (brand.startsWith('ftypavif')) return ['image/avif', 'avif'];
  return undefined;
}

function rowToPhoto(row: PhotoRow): LocationPhoto {
  return { ...row, is_primary: row.is_primary === 1, url: `/photos/${row.file_name}` };
}

export async function loadPhotoSource(src: PhotoSource): Promise<Buffer> {
  const given = [src.file_path, src.image_url, src.image_base64].filter((v) => v !== undefined && v !== '');
  if (given.length !== 1) {
    throw kitchenError(ErrorCode.INVALID_ARGUMENT, 'Give exactly one of file_path, image_url or image_base64', {
      recoverable: true,
    });
  }

  if (src.file_path) {
    const real = (() => {
      try {
        return fs.realpathSync(src.file_path);
      } catch {
        throw kitchenError(ErrorCode.NOT_FOUND, 'Photo file not found on the server', {
          details: { file_path: src.file_path },
          recoverable: true,
          suggested_actions: ['Pass image_url or image_base64 instead, or upload the photo in the dashboard'],
        });
      }
    })();
    const allowed = importDirs();
    if (!allowed.some((d) => real === d || real.startsWith(d + path.sep))) {
      throw kitchenError(ErrorCode.INVALID_ARGUMENT, 'file_path is outside the allowed photo import folders', {
        details: { file_path: src.file_path, allowed_dirs: allowed },
        recoverable: true,
      });
    }
    const stat = fs.statSync(real);
    if (stat.size > MAX_PHOTO_BYTES) {
      throw kitchenError(ErrorCode.INVALID_ARGUMENT, 'Photo is too large', { details: { size_bytes: stat.size } });
    }
    return fs.readFileSync(real);
  }

  if (src.image_url) {
    if (!/^https?:\/\//i.test(src.image_url)) {
      throw kitchenError(ErrorCode.INVALID_ARGUMENT, 'image_url must be http or https');
    }
    let res: Response;
    try {
      res = await fetch(src.image_url, { signal: AbortSignal.timeout(30_000) });
    } catch (e) {
      throw kitchenError(ErrorCode.INTEGRATION_UNAVAILABLE, 'Could not download the photo', {
        details: { image_url: src.image_url, error: String(e) },
        recoverable: true,
      });
    }
    if (!res.ok) {
      throw kitchenError(ErrorCode.INTEGRATION_UNAVAILABLE, `Photo download failed with HTTP ${res.status}`, {
        details: { image_url: src.image_url },
        recoverable: true,
      });
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_PHOTO_BYTES) {
      throw kitchenError(ErrorCode.INVALID_ARGUMENT, 'Photo is too large', { details: { size_bytes: buf.length } });
    }
    return buf;
  }

  const b64 = src.image_base64!.replace(/^data:[^;]+;base64,/, '').replace(/\s/g, '');
  return Buffer.from(b64, 'base64');
}

export class PhotoService {
  constructor(private db: Database.Database) {}

  /** Store image bytes for a location. Validates that it really is an image. */
  save(locationId: string, buf: Buffer, opts?: { caption?: string; make_primary?: boolean }): LocationPhoto {
    if (buf.length > MAX_PHOTO_BYTES) {
      throw kitchenError(ErrorCode.INVALID_ARGUMENT, 'Photo is too large', { details: { size_bytes: buf.length } });
    }
    const kind = sniffImage(buf);
    if (!kind) {
      throw kitchenError(ErrorCode.INVALID_ARGUMENT, 'Not a supported image (jpeg, png, webp, gif, heic, avif)', {
        recoverable: true,
      });
    }
    const [mime, ext] = kind;
    const photoId = generateId('photo');
    const fileName = `${photoId}.${ext}`;
    fs.writeFileSync(path.join(photosDir(), fileName), buf);

    const hasPhotos =
      (this.db.prepare('SELECT COUNT(*) c FROM location_photos WHERE location_id = ?').get(locationId) as { c: number })
        .c > 0;
    const primary = opts?.make_primary || !hasPhotos;

    const tx = this.db.transaction(() => {
      if (primary) {
        this.db.prepare('UPDATE location_photos SET is_primary = 0 WHERE location_id = ?').run(locationId);
      }
      this.db
        .prepare(
          `INSERT INTO location_photos (photo_id, location_id, file_name, mime_type, size_bytes, caption, is_primary, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(photoId, locationId, fileName, mime, buf.length, opts?.caption ?? null, primary ? 1 : 0, new Date().toISOString());
    });
    try {
      tx();
    } catch (e) {
      fs.rmSync(path.join(photosDir(), fileName), { force: true });
      throw e;
    }
    return this.get(photoId)!;
  }

  get(photoId: string): LocationPhoto | undefined {
    const row = this.db.prepare('SELECT * FROM location_photos WHERE photo_id = ?').get(photoId) as PhotoRow | undefined;
    return row ? rowToPhoto(row) : undefined;
  }

  listForLocation(locationId: string): LocationPhoto[] {
    return (
      this.db
        .prepare('SELECT * FROM location_photos WHERE location_id = ? ORDER BY is_primary DESC, created_at DESC')
        .all(locationId) as PhotoRow[]
    ).map(rowToPhoto);
  }

  delete(photoId: string): LocationPhoto {
    const photo = this.get(photoId);
    if (!photo) {
      throw kitchenError(ErrorCode.NOT_FOUND, 'Photo not found', { details: { photo_id: photoId } });
    }
    this.db.prepare('DELETE FROM location_photos WHERE photo_id = ?').run(photoId);
    if (photo.is_primary) {
      const next = this.listForLocation(photo.location_id)[0];
      if (next) this.db.prepare('UPDATE location_photos SET is_primary = 1 WHERE photo_id = ?').run(next.photo_id);
    }
    fs.rmSync(path.join(photosDir(), photo.file_name), { force: true });
    return photo;
  }
}
