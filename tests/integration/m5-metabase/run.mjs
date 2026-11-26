import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { provision } from '../../../infra/full/metabase-setup.mjs';

const operatorPassword = 'local-operator-password';
const biPassword = 'local-bi-password';

test('provisions and replays the authenticated published-view dashboard without duplication', async (context) => {
  const state = {
    databases: [],
    collections: [],
    cards: [],
    dashboards: [],
    nextId: 1,
    cardLinks: new Map(),
    observedQueries: [],
    publicCalls: 0,
  };
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length
      ? JSON.parse(Buffer.concat(chunks).toString())
      : null;
    const url = new URL(request.url, 'http://127.0.0.1');
    const send = (status, data) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(data));
    };
    if (url.pathname.includes('/public') || url.pathname.includes('/embed')) {
      state.publicCalls += 1;
      send(404, {});
      return;
    }
    if (
      url.pathname !== '/api/session' &&
      request.headers['x-metabase-session'] !== 'session'
    ) {
      send(401, { message: 'unauthorized' });
      return;
    }
    if (url.pathname === '/api/session' && request.method === 'POST') {
      assert.equal(body.username, 'operator@example.invalid');
      assert.equal(body.password, operatorPassword);
      send(200, { id: 'session' });
      return;
    }
    if (url.pathname === '/api/database' && request.method === 'GET') {
      send(200, {
        data: state.databases.map(({ id, name, engine }) => ({
          id,
          name,
          engine,
        })),
      });
      return;
    }
    if (url.pathname === '/api/database' && request.method === 'POST') {
      assert.equal(body.details.user, 'analytics_bi');
      assert.equal(body.details.password, biPassword);
      assert.equal(body.details.dbname, 'analytics_demo');
      const created = {
        id: state.nextId++,
        name: body.name,
        engine: body.engine,
        details: body.details,
      };
      state.databases.push(created);
      send(200, { id: created.id });
      return;
    }
    const databaseDetail = url.pathname.match(/^\/api\/database\/(\d+)$/u);
    if (databaseDetail && request.method === 'GET') {
      send(
        200,
        state.databases.find(({ id }) => id === Number(databaseDetail[1])),
      );
      return;
    }
    if (url.pathname === '/api/collection' && request.method === 'GET') {
      send(200, state.collections);
      return;
    }
    if (url.pathname === '/api/collection' && request.method === 'POST') {
      const created = { id: state.nextId++, name: body.name };
      state.collections.push(created);
      send(200, created);
      return;
    }
    if (url.pathname === '/api/card' && request.method === 'GET') {
      send(200, state.cards);
      return;
    }
    if (url.pathname === '/api/card' && request.method === 'POST') {
      assert.equal(body.dataset_query.type, 'native');
      assert.match(body.dataset_query.native.query, /FROM published\./u);
      assert.doesNotMatch(
        body.dataset_query.native.query,
        /\b(raw|stg|core|mart)\./u,
      );
      state.observedQueries.push(body.dataset_query.native.query);
      const created = {
        id: state.nextId++,
        name: body.name,
        collection_id: body.collection_id,
      };
      state.cards.push(created);
      send(200, created);
      return;
    }
    const cardUpdate = url.pathname.match(/^\/api\/card\/(\d+)$/u);
    if (cardUpdate && request.method === 'PUT') {
      assert.match(body.dataset_query.native.query, /FROM published\./u);
      state.observedQueries.push(body.dataset_query.native.query);
      const card = state.cards.find(({ id }) => id === Number(cardUpdate[1]));
      Object.assign(card, {
        name: body.name,
        collection_id: body.collection_id,
      });
      send(200, card);
      return;
    }
    if (url.pathname === '/api/dashboard' && request.method === 'GET') {
      send(200, state.dashboards);
      return;
    }
    if (url.pathname === '/api/dashboard' && request.method === 'POST') {
      const created = {
        id: state.nextId++,
        name: body.name,
        collection_id: body.collection_id,
      };
      state.dashboards.push(created);
      state.cardLinks.set(created.id, []);
      send(200, created);
      return;
    }
    const dashboardDetail = url.pathname.match(/^\/api\/dashboard\/(\d+)$/u);
    if (dashboardDetail && request.method === 'GET') {
      send(200, {
        ...state.dashboards.find(({ id }) => id === Number(dashboardDetail[1])),
        dashcards: state.cardLinks.get(Number(dashboardDetail[1])),
      });
      return;
    }
    if (dashboardDetail && request.method === 'PUT') {
      assert(Array.isArray(body.dashcards));
      const dashcards = body.dashcards.map((card) => ({
        ...card,
        id: card.id < 0 ? state.nextId++ : card.id,
      }));
      assert(
        dashcards.every(({ card_id }) =>
          state.cards.some(({ id }) => id === card_id),
        ),
      );
      state.cardLinks.set(Number(dashboardDetail[1]), dashcards);
      send(200, { dashcards });
      return;
    }
    send(404, { message: 'unexpected route' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  context.after(
    () =>
      new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );

  const address = server.address();
  const config = {
    base: `http://127.0.0.1:${address.port}`,
    email: 'operator@example.invalid',
    password: operatorPassword,
    host: '127.0.0.1',
    port: 55432,
    database: 'analytics_demo',
    biPassword,
  };
  assert.deepEqual(await provision(config), {
    dashboard: 'M5 Analytics Overview',
    cards: 4,
  });
  assert.deepEqual(await provision(config), {
    dashboard: 'M5 Analytics Overview',
    cards: 4,
  });
  assert.equal(state.databases.length, 1);
  assert.equal(state.collections.length, 1);
  assert.equal(state.cards.length, 4);
  assert.equal(state.dashboards.length, 1);
  assert.equal(state.cardLinks.get(state.dashboards[0].id).length, 4);
  assert.equal(state.observedQueries.length, 8);
  assert.equal(state.publicCalls, 0);
  assert.match(state.observedQueries[0], /published\.mart_daily_orders_cash/u);
  assert.match(
    state.observedQueries[1],
    /published\.mart_daily_cancellation_cohort/u,
  );
  assert.match(
    state.observedQueries[2],
    /published\.mart_daily_delivered_sku/u,
  );
  assert.match(state.observedQueries[3], /published\.status/u);

  await assert.rejects(
    provision({ ...config, base: 'https://metabase.example.invalid' }),
    /loopback HTTP origin/u,
  );
});
