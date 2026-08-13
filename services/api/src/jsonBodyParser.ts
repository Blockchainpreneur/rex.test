// Tolerant application/json body parser.
//
// Fastify's default JSON parser rejects `content-type: application/json` with an
// EMPTY body as 400 FST_ERR_CTP_EMPTY_JSON_BODY. Several of our POSTs carry all
// their arguments in the URL and legitimately send no body (e.g.
// /fund/withdraw/:wallet). The same-origin web proxy stamps
// `content-type: application/json` by default, so those requests arrived with an
// empty JSON body and 400'd — the withdraw never enqueued. Treat an empty or
// whitespace-only body as `{}`; malformed JSON still 400s.
import type { FastifyInstance } from 'fastify';

export function installJsonBodyParser(app: FastifyInstance): void {
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    (_req, body, done) => {
      const s = typeof body === 'string' ? body.trim() : body;
      if (s === '' || s == null) return done(null, {});
      try {
        done(null, JSON.parse(s as string));
      } catch (err) {
        (err as { statusCode?: number }).statusCode = 400;
        done(err as Error, undefined);
      }
    },
  );
}
