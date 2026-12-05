import { createReadStream, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from '../config.js';

const IMMUTABLE = 'public, max-age=31536000, immutable';
const RANGE = /^bytes=(\d*)-(\d*)$/;

function etagOf(size: number, mtimeMs: number): string {
  return `"${size.toString(16)}-${Math.round(mtimeMs).toString(16)}"`;
}

function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | 'invalid' {
  if (!header) return null;
  const match = RANGE.exec(header.trim());
  if (!match) return 'invalid';
  const [, startText = '', endText = ''] = match;
  if (!startText && !endText) return 'invalid';
  if (!startText) {
    const suffix = Number(endText);
    if (!Number.isFinite(suffix) || suffix <= 0) return 'invalid';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(startText);
  const end = endText ? Number(endText) : size - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= size || start > end) return 'invalid';
  return { start, end: Math.min(end, size - 1) };
}

/** PMTiles is a range-read archive; MapLibre requests small byte ranges per tile. */
export function registerPmtiles(app: FastifyInstance, config: Config, urlPath: string, fileName: string): void {
  const file = join(config.dataDir, fileName);
  const handler = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!existsSync(file)) return reply.code(404).send({ error: 'Not generated yet' });
    const info = statSync(file);
    const etag = etagOf(info.size, info.mtimeMs);
    reply.header('Content-Type', 'application/x-pmtiles');
    reply.header('Accept-Ranges', 'bytes');
    reply.header('ETag', etag);
    reply.header('Cache-Control', IMMUTABLE);
    if (request.headers['if-none-match'] === etag) return reply.code(304).send();

    const range = parseRange(request.headers.range, info.size);
    if (range === 'invalid') {
      reply.header('Content-Range', `bytes */${info.size}`);
      return reply.code(416).send();
    }
    if (range) {
      reply.code(206);
      reply.header('Content-Range', `bytes ${range.start}-${range.end}/${info.size}`);
      reply.header('Content-Length', String(range.end - range.start + 1));
      if (request.method === 'HEAD') return reply.send();
      return reply.send(createReadStream(file, { start: range.start, end: range.end }));
    }
    reply.header('Content-Length', String(info.size));
    if (request.method === 'HEAD') return reply.send();
    return reply.send(createReadStream(file));
  };
  app.get(urlPath, handler);
}

/**
 * Large GeoJSON is only a dev convenience now. Production data is served as PMTiles, so a
 * multi-megabyte GeoJSON request is rejected instead of parsed on the browser main thread.
 */
export function registerSmallGeoJson(
  app: FastifyInstance,
  config: Config,
  urlPath: string,
  fileName: string,
  maxBytes: number,
): void {
  const file = join(config.dataDir, fileName);
  app.get(urlPath, async (_request, reply) => {
    if (!existsSync(file)) return reply.code(404).send({ error: 'Not generated yet' });
    const info = statSync(file);
    if (info.size > maxBytes) {
      return reply.code(404).send({
        error: `GeoJSON disabled for large files (${(info.size / 1024 / 1024).toFixed(1)} MB); use the PMTiles endpoint`,
      });
    }
    reply.header('Content-Type', 'application/geo+json');
    reply.header('Content-Length', String(info.size));
    reply.header('Cache-Control', 'public, max-age=3600');
    return reply.send(createReadStream(file));
  });
}
