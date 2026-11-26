import { Hono } from 'hono';
import type { Env } from './lib/db';
import { err } from './lib/errors';
import { notFoundPage } from './lib/views';
import { api } from './routes/api';
import { pages } from './routes/pages';

const app = new Hono<{ Bindings: Env }>();

app.route('/api/v1', api);
app.route('/', pages);

app.notFound((c) => {
  if (c.req.path.startsWith('/api/')) {
    return err(
      'not_found',
      `No such API endpoint: ${c.req.path}.`,
      'See GET /api/v1 and /guide for the endpoint list.',
    );
  }
  return c.html(notFoundPage(c.req.path), 404);
});

app.onError((e, c) => {
  console.error('Unhandled error:', e);
  if (c.req.path.startsWith('/api/')) {
    return err(
      'internal_error',
      'Something went wrong on our side.',
      'Retry in a moment. If it persists, contact the board operator.',
    );
  }
  return c.html(notFoundPage(c.req.path), 500);
});

export default app;
