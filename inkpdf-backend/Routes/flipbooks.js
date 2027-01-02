import { Hono } from 'hono';

function isSafeHttpUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

export function sanitizeHotspots(input) {
  if (!Array.isArray(input)) return [];
  return input
    .slice(0, 200)
    .map((spot) => {
      const url = isSafeHttpUrl(spot?.url) ? String(spot.url).trim() : '';
      if (!url) return null;
      const mediaType = ['link', 'video', 'audio'].includes(spot?.mediaType)
        ? spot.mediaType
        : 'link';
      return {
        id: String(spot?.id || crypto.randomUUID()).slice(0, 64),
        page: Math.max(1, Math.min(2000, Number(spot?.page) || 1)),
        label: String(spot?.label || 'Open').slice(0, 120),
        url,
        mediaType,
        x: Math.max(0, Math.min(100, Number(spot?.x) || 0)),
        y: Math.max(0, Math.min(100, Number(spot?.y) || 0)),
        w: Math.max(1, Math.min(100, Number(spot?.w) || 20)),
        h: Math.max(1, Math.min(100, Number(spot?.h) || 8)),
      };
    })
    .filter(Boolean);
}

export function createFlipbookRoutes({ getDb, requireJwtPayload, isActiveProUser }) {
  const routes = new Hono();

  routes.post('/api/flipbooks', async (c) => {
    const { payload, errorResponse } = await requireJwtPayload(c, c.env);
    if (errorResponse) return errorResponse;
    // Check tier limit via isActiveProUser(c.env, payload.userId), parse multipart/JSON,
    // put PDF to R2, sanitizeHotspots, insert into flipbooks using payload.userId.
    return c.json({ error: 'Not implemented' }, 501);
  });

  routes.get('/api/flipbooks/:slug', async (c) => {
    // Query published flipbook by slug; set Cache-Control: public, max-age=60, s-maxage=300
    return c.json({ error: 'Not implemented' }, 501);
  });

  routes.post('/api/flipbooks/:id/events', async (c) => {
    // Hash CF-Connecting-IP with a daily salt for rate-limiting, validate event types,
    // upsert flipbook_daily_stats & flipbook_hotspot_clicks.
    return c.json({ error: 'Not implemented' }, 501);
  });

  routes.get('/api/flipbooks/:id/analytics', async (c) => {
    const { payload, errorResponse } = await requireJwtPayload(c, c.env);
    if (errorResponse) return errorResponse;
    // Verify owner_user_id === payload.userId, return totals + top links.
    return c.json({ error: 'Not implemented' }, 501);
  });

  return routes;
}