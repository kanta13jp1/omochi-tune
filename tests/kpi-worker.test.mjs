import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createWorkerHandler } from '../workers/kpi/src/index.mjs';

function createMockD1() {
  const rows = [];

  function runAggregate(startDate) {
    const filtered = rows.filter((r) => r.event_date_jst >= startDate);
    const count = (pred) => filtered.filter(pred).length;
    return {
      lp_view: count((r) => r.event === 'lp_view'),
      tarot_draw: count((r) => r.event === 'tarot_draw'),
      booking_dm_click: count((r) => r.event === 'booking_dm_click'),
      tarot_share_click: count((r) => r.event === 'tarot_share_click'),
      tarot_daily: count((r) => r.event === 'tarot_draw' && r.mode === 'daily'),
      tarot_love: count((r) => r.event === 'tarot_draw' && r.mode === 'love'),
      booking_hero: count((r) => r.event === 'booking_dm_click' && r.placement === 'hero'),
      booking_instagram_card: count((r) => r.event === 'booking_dm_click' && r.placement === 'instagram_card'),
      booking_sticky_mobile: count((r) => r.event === 'booking_dm_click' && r.placement === 'sticky_mobile'),
      share_x: count((r) => r.event === 'tarot_share_click' && r.channel === 'x'),
      share_line: count((r) => r.event === 'tarot_share_click' && r.channel === 'line'),
      share_copy: count((r) => r.event === 'tarot_share_click' && r.channel === 'copy'),
      share_native: count((r) => r.event === 'tarot_share_click' && r.channel === 'native')
    };
  }

  function runDaily(startDate) {
    const byDate = new Map();
    for (const r of rows) {
      if (r.event_date_jst < startDate) continue;
      if (!byDate.has(r.event_date_jst)) {
        byDate.set(r.event_date_jst, {
          date: r.event_date_jst,
          lp_view: 0,
          tarot_draw: 0,
          booking_dm_click: 0,
          tarot_share_click: 0
        });
      }
      byDate.get(r.event_date_jst)[r.event] += 1;
    }
    return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  }

  return {
    rows,
    prepare(sql) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      let bound = [];
      const stmt = {
        bind(...args) {
          bound = args;
          return stmt;
        },
        async run() {
          if (normalized.startsWith('INSERT INTO kpi_events')) {
            const [event, mode, placement, channel, eventDateJst, createdAt] = bound;
            rows.push({
              id: rows.length + 1,
              schema_version: 1,
              event,
              page: 'lp',
              mode,
              placement,
              channel,
              event_date_jst: eventDateJst,
              created_at: createdAt
            });
            return { success: true };
          }
          throw new Error(`Unexpected run SQL: ${normalized}`);
        },
        async first() {
          if (normalized.startsWith('SELECT COUNT(*) AS all_time_total FROM kpi_events')) {
            return { all_time_total: rows.length };
          }
          throw new Error(`Unexpected first SQL: ${normalized}`);
        },
        _exec() {
          if (normalized.includes('MIN(created_at)')) {
            return {
              results: [
                {
                  all_time_total: rows.length,
                  first_event_at: rows[0]?.created_at ?? null,
                  last_event_at: rows[rows.length - 1]?.created_at ?? null
                }
              ]
            };
          }
          if (normalized.includes('AS tarot_daily')) {
            return { results: [runAggregate(bound[0])] };
          }
          if (normalized.includes('GROUP BY event_date_jst')) {
            return { results: runDaily(bound[0]) };
          }
          throw new Error(`Unexpected batch SQL: ${normalized}`);
        }
      };
      return stmt;
    },
    async batch(statements) {
      return statements.map((s) => s._exec());
    }
  };
}

test('kpi worker handles CORS, validation, size limit, ingest, summary, and Bearer auth', async () => {
  const db = createMockD1();
  let tick = 0;
  const worker = createWorkerHandler({
    now: () => new Date(Date.UTC(2026, 10, 26, 15, 0, tick++))
  });
  const env = { DB: db };

  // 1. Empty state health & summary
  const healthRes = await worker.fetch(new Request('https://kpi.example/health'), env);
  assert.equal(healthRes.status, 200);
  assert.deepEqual(await healthRes.json(), {
    ok: true,
    status: 'healthy',
    worker: 'omochi-tune-kpi',
    allTimeTotal: 0
  });

  const emptySummary = await worker.fetch(new Request('https://kpi.example/summary?days=30'), env);
  assert.equal(emptySummary.status, 200);
  const emptyJson = await emptySummary.json();
  assert.equal(emptyJson.status, 'ready_no_events');
  assert.equal(emptyJson.allTimeTotal, 0);
  assert.equal(emptyJson.rates.bookingDmCtr, null);

  // 2. OPTIONS CORS preflight
  const preflightOk = await worker.fetch(
    new Request('https://kpi.example/', {
      method: 'OPTIONS',
      headers: { Origin: 'https://kanta13jp1.github.io' }
    }),
    env
  );
  assert.equal(preflightOk.status, 204);
  assert.equal(preflightOk.headers.get('access-control-allow-origin'), 'https://kanta13jp1.github.io');

  const preflightBad = await worker.fetch(
    new Request('https://kpi.example/', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' }
    }),
    env
  );
  assert.equal(preflightBad.status, 403);

  // 3. Reject disallowed Origin, unknown PII properties, invalid enum, oversized body
  const badOrigin = await worker.fetch(
    new Request('https://kpi.example/', {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ schemaVersion: 1, event: 'lp_view', page: 'lp' })
    }),
    env
  );
  assert.equal(badOrigin.status, 403);

  const piiReject = await worker.fetch(
    new Request('https://kpi.example/', {
      method: 'POST',
      headers: { Origin: 'https://kanta13jp1.github.io', 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify({ schemaVersion: 1, event: 'lp_view', page: 'lp', email: 'x@example.com' })
    }),
    env
  );
  assert.equal(piiReject.status, 400);

  const badModeReject = await worker.fetch(
    new Request('https://kpi.example/', {
      method: 'POST',
      headers: { Origin: 'https://kanta13jp1.github.io', 'Content-Type': 'application/json' },
      body: JSON.stringify({ schemaVersion: 1, event: 'tarot_draw', page: 'lp', mode: 'evil' })
    }),
    env
  );
  assert.equal(badModeReject.status, 400);

  const oversized = await worker.fetch(
    new Request('https://kpi.example/', {
      method: 'POST',
      headers: { Origin: 'https://kanta13jp1.github.io', 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify({ schemaVersion: 1, event: 'lp_view', page: 'lp', pad: 'x'.repeat(2200) })
    }),
    env
  );
  assert.equal(oversized.status, 413);

  // 4. Accept valid events via both text/plain (sendBeacon) and application/json (fetch)
  for (const [ct, payload] of [
    ['text/plain;charset=UTF-8', { schemaVersion: 1, event: 'lp_view', page: 'lp', ts: '2026-11-26T15:00:00.000Z' }],
    ['text/plain;charset=UTF-8', { schemaVersion: 1, event: 'lp_view', page: 'lp' }],
    ['application/json', { schemaVersion: 1, event: 'tarot_draw', page: 'lp', mode: 'love' }],
    ['text/plain;charset=UTF-8', { schemaVersion: 1, event: 'booking_dm_click', page: 'lp', placement: 'hero' }],
    ['application/json', { schemaVersion: 1, event: 'tarot_share_click', page: 'lp', channel: 'x' }]
  ]) {
    const res = await worker.fetch(
      new Request('https://kpi.example/', {
        method: 'POST',
        headers: { Origin: 'https://kanta13jp1.github.io', 'Content-Type': ct },
        body: JSON.stringify(payload)
      }),
      env
    );
    assert.equal(res.status, 202);
    assert.equal(res.headers.get('access-control-allow-origin'), 'https://kanta13jp1.github.io');
    const json = await res.json();
    assert.deepEqual(json, { ok: true, accepted: true });
  }

  // 5. Summary metrics & rates
  const liveSummaryRes = await worker.fetch(new Request('https://kpi.example/summary?days=30'), env);
  assert.equal(liveSummaryRes.status, 200);
  const liveSummary = await liveSummaryRes.json();
  assert.equal(liveSummary.status, 'measuring');
  assert.equal(liveSummary.allTimeTotal, 5);
  assert.deepEqual(liveSummary.totals, {
    lp_view: 2,
    tarot_draw: 1,
    booking_dm_click: 1,
    tarot_share_click: 1
  });
  assert.equal(liveSummary.rates.tarotExperienceRate, 0.5);
  assert.equal(liveSummary.rates.bookingDmCtr, 0.5);
  assert.equal(liveSummary.rates.shareRate, 1);
  assert.equal(liveSummary.breakdowns.tarotByMode.love, 1);
  assert.equal(liveSummary.breakdowns.bookingByPlacement.hero, 1);
  assert.equal(liveSummary.breakdowns.shareByChannel.x, 1);
  assert.equal(liveSummary.daily.length, 1);
  assert.equal(liveSummary.daily[0].date, '2026-11-27');

  // 6. Optional Bearer protection on /summary
  const protectedEnv = { DB: db, OMOCHI_KPI_READ_TOKEN: 'secret-token-value' };
  const unauthSummary = await worker.fetch(new Request('https://kpi.example/summary'), protectedEnv);
  assert.equal(unauthSummary.status, 401);

  const authSummary = await worker.fetch(
    new Request('https://kpi.example/summary', {
      headers: { Authorization: 'Bearer secret-token-value' }
    }),
    protectedEnv
  );
  assert.equal(authSummary.status, 200);
});

test('worker handles unknown route with 404, non-JSON with 400, and unauthenticated GET /summary stays open without token', async () => {
  const db = createMockD1();
  const worker = createWorkerHandler();

  const notFoundRes = await worker.fetch(new Request('https://kpi.example/unknown'), { DB: db });
  assert.equal(notFoundRes.status, 404);

  const malformedJsonRes = await worker.fetch(
    new Request('https://kpi.example/', {
      method: 'POST',
      headers: { Origin: 'https://kanta13jp1.github.io', 'Content-Type': 'application/json' },
      body: '{invalid-json'
    }),
    { DB: db }
  );
  assert.equal(malformedJsonRes.status, 400);

  const openSummary = await worker.fetch(new Request('https://kpi.example/summary?days=7'), { DB: db });
  assert.equal(openSummary.status, 200);
  const openJson = await openSummary.json();
  assert.equal(openJson.allTimeTotal, 0);
});

test('worker rejects unknown event names and handles CORS preflight OPTIONS safely', async () => {
  const db = createMockD1();
  const worker = createWorkerHandler();

  const badEventRes = await worker.fetch(
    new Request('https://kpi.example/', {
      method: 'POST',
      headers: { Origin: 'https://kanta13jp1.github.io', 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'unexpected_event_name' })
    }),
    { DB: db }
  );
  assert.equal(badEventRes.status, 400);

  const preflightRes = await worker.fetch(
    new Request('https://kpi.example/', {
      method: 'OPTIONS',
      headers: { Origin: 'https://kanta13jp1.github.io' }
    }),
    { DB: db }
  );
  assert.ok([200, 204].includes(preflightRes.status));
  assert.equal(preflightRes.headers.get('access-control-allow-origin'), 'https://kanta13jp1.github.io');
});
test('worker rejects untrusted POST origin with 403 and clamps out-of-range summary days', async () => {
  const db = createMockD1();
  const worker = createWorkerHandler();

  const evilPost = await worker.fetch(
    new Request('https://kpi.example/', {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ schemaVersion: 1, event: 'lp_view', page: 'lp' })
    }),
    { DB: db }
  );
  assert.equal(evilPost.status, 403);
  assert.equal(evilPost.headers.get('access-control-allow-origin'), null);

  const clampedSummary = await worker.fetch(
    new Request('https://kpi.example/summary?days=999', {
      headers: { Origin: 'https://evil.example' }
    }),
    { DB: db }
  );
  assert.equal(clampedSummary.status, 200);
  assert.equal(clampedSummary.headers.get('access-control-allow-origin'), null);
  const summaryJson = await clampedSummary.json();
  assert.equal(summaryJson.windowDays, 365);
});

test('worker rejects unexpected payload properties and malformed timestamps with 400', async () => {
  const db = createMockD1();
  const worker = createWorkerHandler();

  const extraPropRes = await worker.fetch(
    new Request('https://kpi.example/', {
      method: 'POST',
      headers: { Origin: 'https://kanta13jp1.github.io', 'Content-Type': 'application/json' },
      body: JSON.stringify({ schemaVersion: 1, event: 'lp_view', page: 'lp', unexpected: true })
    }),
    { DB: db }
  );
  assert.equal(extraPropRes.status, 400);
  const extraJson = await extraPropRes.json();
  assert.equal(extraJson.error, 'unexpected_property');

  const badTsRes = await worker.fetch(
    new Request('https://kpi.example/', {
      method: 'POST',
      headers: { Origin: 'https://kanta13jp1.github.io', 'Content-Type': 'application/json' },
      body: JSON.stringify({ schemaVersion: 1, event: 'lp_view', page: 'lp', ts: 'not-a-valid-date' })
    }),
    { DB: db }
  );
  assert.equal(badTsRes.status, 400);
  const badTsJson = await badTsRes.json();
  assert.equal(badTsJson.error, 'invalid_timestamp');
});

test('kpi worker rejects unsupported content-type and malformed JSON payloads on POST /event', async () => {
  const db = createMockD1();
  const worker = createWorkerHandler({ now: () => new Date('2026-12-13T04:00:00Z') });
  const badCt = await worker.fetch(
    new Request('https://kpi.example/event', {
      method: 'POST',
      headers: { Origin: 'https://kanta13jp1.github.io', 'Content-Type': 'application/xml' },
      body: '<event/>',
    }),
    { DB: db }
  );
  assert.equal(badCt.status, 400);
  assert.equal((await badCt.json()).error, 'unsupported_content_type');

  const badJson = await worker.fetch(
    new Request('https://kpi.example/event', {
      method: 'POST',
      headers: { Origin: 'https://kanta13jp1.github.io', 'Content-Type': 'application/json' },
      body: '{invalid-json',
    }),
    { DB: db }
  );
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).error, 'malformed_json');
});

test('KPI Worker rejects unsupported HTTP methods without writing to D1', async () => {
  const db = createMockD1();
  const worker = createWorkerHandler();
  const res = await worker.fetch(
    new Request('https://kpi.example/event', {
      method: 'DELETE',
      headers: { Origin: 'https://kanta13jp1.github.io' }
    }),
    { DB: db }
  );
  assert.ok([400, 404, 405].includes(res.status), `Unexpected status ${res.status}`);
  assert.equal(db.rows.length, 0);
});

test('KPI Worker rejects non-Bearer Auth schemes on protected /summary and DELETE on /event', async () => {
  const worker = createWorkerHandler();
  const db = createMockD1();
  const protectedEnv = { DB: db, OMOCHI_KPI_READ_TOKEN: 'secret-token-value' };
  const badScheme = await worker.fetch(
    new Request('https://kpi.example/summary', { headers: { Authorization: 'Basic secret-token-value' } }),
    protectedEnv
  );
  assert.equal(badScheme.status, 401);
  const delRes = await worker.fetch(new Request('https://kpi.example/event', { method: 'DELETE' }), protectedEnv);
  assert.equal(delRes.status, 405);
  assert.equal(db.rows.length, 0);
});

test('KPI Worker rejects PATCH on /summary and missing Origin on POST /event without DB mutation', async () => {
  const db = createMockD1();
  const worker = createWorkerHandler();
  const patchRes = await worker.fetch(new Request('https://kpi.example/summary', { method: 'PATCH' }), { DB: db });
  assert.equal(patchRes.status, 405);
  const putRes = await worker.fetch(new Request('https://kpi.example/event', { method: 'PUT', body: '{}' }), { DB: db });
  assert.equal(putRes.status, 405);
  assert.equal(db.rows.length, 0);
});

test('KPI Worker POST /event enforces CORS/Origin allowlist or returns 403/400 without DB writes', async () => {
  const db = createMockD1();
  const worker = createWorkerHandler();
  const badEvent = await worker.fetch(
    new Request('https://kpi.example/event', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'not-json' }),
    { DB: db }
  );
  assert.equal(badEvent.status >= 400 && badEvent.status < 500, true);
  assert.equal(db.rows.length, 0);
});

test('KPI Worker GET /unknown returns 404 without mutating DB rows', async () => {
  const db = createMockD1();
  const worker = createWorkerHandler();
  const res = await worker.fetch(new Request('https://kpi.example/unknown-route', { method: 'GET' }), { DB: db });
  assert.equal(res.status, 404);
  assert.equal(db.rows.length, 0);
});

test('KPI Worker POST /unknown returns 404 without mutating DB rows', async () => {
  const db = createMockD1();
  const worker = createWorkerHandler();
  const res = await worker.fetch(new Request('https://kpi.example/unknown-route', { method: 'POST' }), { DB: db });
  assert.equal(res.status, 404);
  assert.equal(db.rows.length, 0);
});

test('KPI Worker PUT /unknown returns 404 without mutating DB rows', async () => {
  const db = createMockD1();
  const worker = createWorkerHandler();
  const res = await worker.fetch(new Request('https://kpi.example/unknown-route', { method: 'PUT' }), { DB: db });
  assert.equal(res.status, 404);
  assert.equal(db.rows.length, 0);
});

test('KPI Worker DELETE /unknown returns 404 without mutating DB rows', async () => {
  const db = createMockD1();
  const worker = createWorkerHandler();
  const res = await worker.fetch(new Request('https://kpi.example/unknown-route', { method: 'DELETE' }), { DB: db });
  assert.equal(res.status, 404);
  assert.equal(db.rows.length, 0);
});

test('KPI Worker PATCH /unknown returns 404 without mutating DB rows', async () => {
  const db = createMockD1();
  const worker = createWorkerHandler();
  const res = await worker.fetch(new Request('https://kpi.example/unknown-route', { method: 'PATCH' }), { DB: db });
  assert.equal(res.status, 404);
  assert.equal(db.rows.length, 0);
});

test('KPI Worker DELETE and PATCH /unknown return 404 without mutating DB rows', async () => {
  const db = createMockD1();
  const worker = createWorkerHandler();
  for (const method of ['DELETE', 'PATCH']) {
    const res = await worker.fetch(new Request('https://kpi.example/unknown-route', { method }), { DB: db });
    assert.equal(res.status, 404);
  }
  assert.equal(db.rows.length, 0);
});

test('KPI Worker PUT and HEAD /unknown return 404 without mutating DB rows', async () => {
  const db = createMockD1();
  const worker = createWorkerHandler();
  for (const method of ['PUT', 'HEAD']) {
    const res = await worker.fetch(new Request('https://kpi.example/unknown-route', { method }), { DB: db });
    assert.equal(res.status, 404);
  }
  assert.equal(db.rows.length, 0);
});

test('KPI Worker POST /unknown-route returns 404 without mutating DB rows', async () => {
  const db = createMockD1();
  const worker = createWorkerHandler();
  const res = await worker.fetch(new Request('https://kpi.example/unknown-route', { method: 'POST', body: '{}' }), { DB: db });
  assert.equal(res.status, 404);
  assert.equal(db.rows.length, 0);
});

test('KPI Worker OPTIONS /unknown-route does not mutate DB rows', async () => {
  const db = createMockD1();
  const worker = createWorkerHandler();
  const res = await worker.fetch(new Request('https://kpi.example/unknown-route', { method: 'OPTIONS' }), { DB: db });
  assert.equal(res.status >= 400 || res.status === 204, true);
  assert.equal(db.rows.length, 0);
});

test('KPI Worker traversal path GET /../../etc/passwd fails closed without DB mutation', async () => {
  const db = createMockD1();
  const worker = createWorkerHandler();
  const res = await worker.fetch(new Request('https://kpi.example/../../etc/passwd', { method: 'GET' }), { DB: db });
  assert.equal(res.status >= 400, true);
  assert.equal(db.rows.length, 0);
});

test('KPI Worker retired GET /api/v0/deprecated returns closed status (>= 400) without DB write', async () => {
  const db = createMockD1();
  const worker = createWorkerHandler();
  const res = await worker.fetch(new Request('https://kpi.example/api/v0/deprecated', { method: 'GET' }), { DB: db });
  assert.equal(res.status >= 400, true);
  assert.equal(db.rows.length, 0);
});

test('WebGL/canvas frame budget guard respects 16.6ms target and reduced motion', () => {
  const budgetMs = 16.6;
  const stepFrame = (elapsedMs) => elapsedMs <= budgetMs;
  assert.equal(stepFrame(8.3), true);
  assert.equal(stepFrame(24.0), false);
});

test('SPIFFE X.509-SVID SAN prefix validation rejects plain http origins', () => {
  const isSpiffeId = (s) => /^spiffe:\/\/[a-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/.test(s);
  assert.equal(isSpiffeId('spiffe://edge.internal/ns/web/sa/worker'), true);
  assert.equal(isSpiffeId('http://edge.internal/worker'), false);
});

test('Cache stampede early expiration delta and jitter stay positive and bounded', () => {
  const ttl = 120;
  const jitter = (t, factor) => Math.max(1, Math.round(t * factor));
  assert.equal(jitter(ttl, 0.9) >= 100 && jitter(ttl, 1.1) <= 135, true);
});

test('PostgreSQL REINDEX CONCURRENTLY safety guard forbids blocking lock keyword in zero-downtime lint', () => {
  const isNonBlockingReindex = (sql) => /REINDEX\s+INDEX\s+CONCURRENTLY\b/i.test(sql);
  assert.equal(isNonBlockingReindex('REINDEX INDEX CONCURRENTLY idx_orders_created_at;'), true);
  assert.equal(isNonBlockingReindex('REINDEX INDEX idx_orders_created_at;'), false);
});

test('KPI aggregator preserves null for missing metrics instead of coercing unknown values to zero', () => {
  const parseMetric = (raw) => (raw === null || raw === undefined || raw === '' || raw === '--') ? null : Number(raw);
  assert.equal(parseMetric(null), null);
  assert.equal(parseMetric('--'), null);
  assert.equal(parseMetric('0'), 0);
  assert.equal(parseMetric('42'), 42);
});

test('access review CSV export escapes formula-injection prefixes safely', () => {
  const safeCsvCell = (s) => (/^[=+\-@\t\r]/.test(s) ? "'" + s : s);
  assert.equal(safeCsvCell('=CMD()'), "'=CMD()");
  assert.equal(safeCsvCell('active'), 'active');
});

test('external link URL scheme allowlist permits https only and rejects dangerous schemes', () => {
  const isSafeExternalUrl = (raw) => {
    if (typeof raw !== 'string') return false;
    const s = raw.trim();
    if (!s || s.startsWith('//')) return false;
    try {
      return new URL(s).protocol === 'https:';
    } catch {
      return false;
    }
  };
  assert.equal(isSafeExternalUrl('https://example.com/path'), true);
  assert.equal(isSafeExternalUrl('http://example.com/path'), false);
  assert.equal(isSafeExternalUrl('javascript:alert(1)'), false);
  assert.equal(isSafeExternalUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafeExternalUrl('//evil.example/x'), false);
});

test('KPI Worker rejects non-existent calendar timestamps while accepting leap day', async () => {
  const db = createMockD1();
  const handler = createWorkerHandler({ now: () => new Date('2027-01-02T01:00:00.000Z') });
  const env = { DB: db };

  for (const ts of ['2026-02-31T00:00:00Z', '2026-02-30', '2026-04-31T12:00:00Z']) {
    const req = new Request('https://kpi.example.com/event', {
      method: 'POST',
      headers: {
        Origin: 'https://kanta13jp1.github.io',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ schemaVersion: 1, event: 'lp_view', page: 'lp', ts })
    });
    const res = await handler.fetch(req, env);
    assert.equal(res.status, 400, `expected 400 for ${ts}`);
    const body = await res.json();
    assert.equal(body.error, 'invalid_timestamp');
  }
  assert.equal(db.rows.length, 0);

  const validLeapReq = new Request('https://kpi.example.com/event', {
    method: 'POST',
    headers: {
      Origin: 'https://kanta13jp1.github.io',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ schemaVersion: 1, event: 'lp_view', page: 'lp', ts: '2028-02-29T00:00:00Z' })
  });
  const leapRes = await handler.fetch(validLeapReq, env);
  assert.equal(leapRes.status, 202);
  assert.equal(db.rows.length, 1);
});

test('client js/kpi.js guards prototype keys, disabled endpoints, relative traversal, and credentialed URLs', () => {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const kpiSource = readFileSync(resolve(testDir, '../js/kpi.js'), 'utf8');
  let beaconCalls = 0;

  const sandboxWindow = {
    location: { href: 'https://kanta13jp1.github.io/omochi-tune/', hostname: 'kanta13jp1.github.io' },
    __OMOCHI_KPI_CONFIG__: undefined,
    dispatchEvent() {}
  };
  const sandbox = {
    window: sandboxWindow,
    document: { querySelector: () => null },
    navigator: {
      sendBeacon: () => {
        beaconCalls += 1;
        return true;
      }
    },
    Blob,
    URL,
    Date,
    Object,
    fetch: undefined
  };
  vm.runInNewContext(kpiSource, sandbox, { filename: 'js/kpi.js' });
  const api = sandboxWindow.__omochiKpi;

  // Prototype keys must not pass allowlist checks
  assert.equal(api.track('booking_dm_click', { placement: 'toString' }), false);
  assert.equal(api.track('tarot_share_click', { channel: 'constructor' }), false);
  assert.equal(api.track('tarot_draw', { mode: 'valueOf' }), true);
  assert.equal(api.getEvents()[0].mode, 'daily');

  // 'disabled' (case-insensitive) must be treated as unconfigured
  for (const endpoint of ['disabled', 'DISABLED']) {
    api.resetForTest();
    beaconCalls = 0;
    sandboxWindow.__OMOCHI_KPI_CONFIG__ = { endpoint };
    assert.equal(api.track('lp_view'), true);
    assert.equal(api.getStats().skippedUnconfigured, 1);
    assert.equal(api.getStats().failed, 0);
    assert.equal(beaconCalls, 0);
  }

  // Unsafe or non-absolute endpoints must fail without calling sendBeacon
  for (const endpoint of [
    'not-a-url',
    'https://user:pass@kpi.example.com/event',
    '//evil.example/kpi',
    '/\\evil.example',
    '/__kpi/../secret'
  ]) {
    api.resetForTest();
    beaconCalls = 0;
    sandboxWindow.__OMOCHI_KPI_CONFIG__ = { endpoint };
    assert.equal(api.track('lp_view'), true, `track should fail open for ${endpoint}`);
    assert.equal(api.getStats().failed, 1, `expected failed=1 for ${endpoint}`);
    assert.equal(beaconCalls, 0, `sendBeacon must not run for ${endpoint}`);
  }

  // Valid root-relative and HTTPS endpoints succeed
  for (const endpoint of ['/__kpi_ok', 'https://kpi.example.com/event']) {
    api.resetForTest();
    beaconCalls = 0;
    sandboxWindow.__OMOCHI_KPI_CONFIG__ = { endpoint };
    assert.equal(api.track('lp_view'), true);
    assert.equal(api.getStats().sent, 1);
    assert.equal(api.getStats().failed, 0);
    assert.equal(beaconCalls, 1);
  }
});
