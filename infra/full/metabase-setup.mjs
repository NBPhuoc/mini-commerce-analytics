import { pathToFileURL } from 'node:url';

const SOURCE_NAME = 'M5 published analytics (analytics_bi)';
const COLLECTION_NAME = 'M5 Protected Demo';
const DASHBOARD_NAME = 'M5 Analytics Overview';
const CARD_DEFINITIONS = [
  {
    name: 'M5 · Orders, merchandise and cash',
    display: 'table',
    query: `SELECT business_date, placed_orders, delivered_orders, completed_orders,
       ordered_merchandise_vnd, delivered_merchandise_vnd, collected_vnd,
       refunded_vnd, net_cash_vnd, aov_vnd
FROM published.mart_daily_orders_cash
ORDER BY business_date`,
    row: 0,
    col: 0,
    size_x: 12,
    size_y: 5,
  },
  {
    name: 'M5 · Order cancellation cohort',
    display: 'line',
    query: `SELECT business_date, placed_orders, cancelled_orders, cancellation_rate
FROM published.mart_daily_cancellation_cohort
ORDER BY business_date`,
    row: 5,
    col: 0,
    size_x: 6,
    size_y: 5,
  },
  {
    name: 'M5 · Top delivered categories and SKUs',
    display: 'table',
    query: `WITH ranked AS (
  SELECT 'category' AS kind, category_id || ' · ' || category_name AS item,
         SUM(delivered_quantity)::bigint AS delivered_quantity,
         SUM(delivered_merchandise_vnd)::bigint AS delivered_merchandise_vnd
  FROM published.mart_daily_delivered_sku
  GROUP BY category_id, category_name
  UNION ALL
  SELECT 'sku', sku_id || ' · ' || sku_name,
         SUM(delivered_quantity)::bigint,
         SUM(delivered_merchandise_vnd)::bigint
  FROM published.mart_daily_delivered_sku
  GROUP BY sku_id, sku_name
), numbered AS (
  SELECT *, ROW_NUMBER() OVER (PARTITION BY kind ORDER BY delivered_quantity DESC, item) AS rank
  FROM ranked
)
SELECT kind, rank, item, delivered_quantity, delivered_merchandise_vnd
FROM numbered
WHERE rank <= 10
ORDER BY kind, rank`,
    row: 5,
    col: 6,
    size_x: 6,
    size_y: 5,
  },
  {
    name: 'M5 · Pipeline freshness',
    display: 'table',
    query: `SELECT current_version, cutoff_revision, last_success_at,
       source_cutoff_at, now() - source_cutoff_at AS age, stale, last_error
FROM published.status`,
    row: 10,
    col: 0,
    size_x: 12,
    size_y: 3,
  },
];

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

function configFromEnv() {
  const base = new URL(required('METABASE_BASE_URL'));
  if (
    base.protocol !== 'http:' ||
    !LOOPBACK.has(base.hostname) ||
    base.username ||
    base.password ||
    base.pathname !== '/' ||
    base.search ||
    base.hash
  ) {
    throw new Error('METABASE_BASE_URL must be a loopback HTTP origin');
  }
  const port = Number(required('ANALYTICS_BI_PORT'));
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('ANALYTICS_BI_PORT must be a valid TCP port');
  const host = required('ANALYTICS_BI_HOST');
  if (/[/@\s]/u.test(host)) throw new Error('ANALYTICS_BI_HOST is invalid');
  const database = required('ANALYTICS_BI_DBNAME');
  if (!/^[a-zA-Z0-9_]+$/u.test(database))
    throw new Error('ANALYTICS_BI_DBNAME is invalid');
  return {
    base: base.origin,
    email: required('METABASE_ADMIN_EMAIL'),
    password: required('METABASE_ADMIN_PASSWORD'),
    host,
    port,
    database,
    biPassword: required('ANALYTICS_BI_PASSWORD'),
  };
}

async function api(base, path, { method = 'GET', token, body } = {}) {
  const headers = { accept: 'application/json' };
  if (token) headers['x-metabase-session'] = token;
  if (body !== undefined) headers['content-type'] = 'application/json';
  let response;
  try {
    response = await fetch(new URL(path, base), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error(`Metabase request failed: ${method} ${path}`);
  }
  const text = await response.text();
  let result;
  try {
    result = text ? JSON.parse(text) : null;
  } catch {
    result = null;
  }
  if (!response.ok)
    throw new Error(
      `Metabase request failed: ${method} ${path} (HTTP ${response.status})`,
    );
  return result;
}

function list(value, label) {
  const items = Array.isArray(value) ? value : value?.data;
  if (!Array.isArray(items))
    throw new Error(`Metabase returned invalid ${label}`);
  return items;
}

function byName(items, name, label) {
  const matches = items.filter((item) => item?.name === name);
  if (matches.length > 1) throw new Error(`Multiple ${label} named ${name}`);
  return matches[0];
}

async function ensureDatabase(config, token) {
  const databases = list(
    await api(config.base, '/api/database', { token }),
    'databases',
  );
  const existing = byName(databases, SOURCE_NAME, 'data sources');
  if (existing) {
    if (!Number.isInteger(existing.id))
      throw new Error('Existing analytics data source has no ID');
    const detail = await api(config.base, `/api/database/${existing.id}`, {
      token,
    });
    const source = detail?.details;
    if (
      detail?.engine !== 'postgres' ||
      source?.host !== config.host ||
      Number(source?.port) !== config.port ||
      source?.dbname !== config.database ||
      source?.user !== 'analytics_bi'
    ) {
      throw new Error(
        'Existing analytics data source does not match the analytics_bi target',
      );
    }
    return existing.id;
  }
  const created = await api(config.base, '/api/database', {
    method: 'POST',
    token,
    body: {
      engine: 'postgres',
      name: SOURCE_NAME,
      details: {
        host: config.host,
        port: config.port,
        dbname: config.database,
        user: 'analytics_bi',
        password: config.biPassword,
        ssl: false,
      },
      is_on_demand: false,
      is_full_sync: false,
    },
  });
  if (!Number.isInteger(created?.id))
    throw new Error('Metabase did not create the analytics data source');
  return created.id;
}

async function ensureCollection(config, token) {
  const collections = list(
    await api(config.base, '/api/collection?tree=true', { token }),
    'collections',
  );
  const existing = byName(collections, COLLECTION_NAME, 'collections');
  if (existing) {
    if (!Number.isInteger(existing.id))
      throw new Error('Existing M5 collection has no ID');
    return existing.id;
  }
  const created = await api(config.base, '/api/collection', {
    method: 'POST',
    token,
    body: {
      name: COLLECTION_NAME,
      description: 'Protected local M5 analytics demo.',
    },
  });
  if (!Number.isInteger(created?.id))
    throw new Error('Metabase did not create the M5 collection');
  return created.id;
}

async function ensureCard(
  config,
  token,
  databaseId,
  collectionId,
  definition,
  cards,
) {
  const existing = byName(cards, definition.name, 'cards');
  const body = {
    name: definition.name,
    description:
      'Aggregate-only query against the published M5 view; no operational or customer-level data.',
    display: definition.display,
    collection_id: collectionId,
    type: 'question',
    visualization_settings: {},
    dataset_query: {
      database: databaseId,
      type: 'native',
      native: { query: definition.query },
      parameters: [],
    },
  };
  let card;
  if (existing) {
    if (
      !Number.isInteger(existing.id) ||
      existing.collection_id !== collectionId
    )
      throw new Error(
        `Existing card ${definition.name} is outside the M5 collection`,
      );
    card = await api(config.base, `/api/card/${existing.id}`, {
      method: 'PUT',
      token,
      body,
    });
  } else {
    card = await api(config.base, '/api/card', { method: 'POST', token, body });
  }
  const cardId = card?.id ?? existing?.id;
  if (!Number.isInteger(cardId))
    throw new Error(`Metabase did not save card ${definition.name}`);
  return cardId;
}

async function ensureDashboard(config, token, collectionId) {
  const dashboards = list(
    await api(config.base, '/api/dashboard?f=all', { token }),
    'dashboards',
  );
  const existing = byName(dashboards, DASHBOARD_NAME, 'dashboards');
  if (existing) {
    if (
      !Number.isInteger(existing.id) ||
      existing.collection_id !== collectionId
    )
      throw new Error('Existing M5 dashboard is outside the M5 collection');
    const detail = await api(config.base, `/api/dashboard/${existing.id}`, {
      token,
    });
    return {
      id: existing.id,
      dashcards: list(detail?.dashcards ?? [], 'dashboard cards'),
    };
  }
  const created = await api(config.base, '/api/dashboard', {
    method: 'POST',
    token,
    body: {
      name: DASHBOARD_NAME,
      description:
        'Authenticated local dashboard. All cards read published aggregate views.',
      collection_id: collectionId,
      parameters: [],
    },
  });
  if (!Number.isInteger(created?.id))
    throw new Error('Metabase did not create the M5 dashboard');
  return { id: created.id, dashcards: [] };
}

function validateConfig(config) {
  let base;
  try {
    base = new URL(config.base);
  } catch {
    throw new Error('METABASE_BASE_URL must be a loopback HTTP origin');
  }
  if (
    base.protocol !== 'http:' ||
    !LOOPBACK.has(base.hostname) ||
    base.username ||
    base.password ||
    base.pathname !== '/' ||
    base.search ||
    base.hash
  ) {
    throw new Error('METABASE_BASE_URL must be a loopback HTTP origin');
  }
  if (
    typeof config.email !== 'string' ||
    !config.email ||
    typeof config.password !== 'string' ||
    !config.password ||
    typeof config.host !== 'string' ||
    !Number.isInteger(config.port) ||
    config.port < 1 ||
    config.port > 65535 ||
    typeof config.database !== 'string' ||
    !/^[a-zA-Z0-9_]+$/u.test(config.database) ||
    typeof config.biPassword !== 'string' ||
    !config.biPassword
  ) {
    throw new Error('Invalid Metabase provisioning configuration');
  }
}

export async function provision(config = configFromEnv()) {
  validateConfig(config);
  const session = await api(config.base, '/api/session', {
    method: 'POST',
    body: { username: config.email, password: config.password },
  });
  if (typeof session?.id !== 'string' || !session.id)
    throw new Error('Metabase local authentication failed');
  const token = session.id;
  const databaseId = await ensureDatabase(config, token);
  const collectionId = await ensureCollection(config, token);
  const cards = list(
    await api(config.base, `/api/card?f=all`, { token }),
    'cards',
  );
  const dashboard = await ensureDashboard(config, token, collectionId);
  const additions = [];
  for (const definition of CARD_DEFINITIONS) {
    const cardId = await ensureCard(
      config,
      token,
      databaseId,
      collectionId,
      definition,
      cards,
    );
    const existing = dashboard.dashcards.find(
      (item) => item?.card_id === cardId,
    );
    if (!existing) {
      additions.push({
        id: -(additions.length + 1),
        card_id: cardId,
        row: definition.row,
        col: definition.col,
        size_x: definition.size_x,
        size_y: definition.size_y,
      });
    }
  }
  if (additions.length) {
    await api(config.base, '/api/dashboard/' + dashboard.id, {
      method: 'PUT',
      token,
      body: { dashcards: [...dashboard.dashcards, ...additions] },
    });
  }
  return { dashboard: DASHBOARD_NAME, cards: CARD_DEFINITIONS.length };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const result = await provision();
    console.log(
      `Provisioned ${result.dashboard} (${result.cards} published-view cards).`,
    );
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : 'Metabase provisioning failed',
    );
    process.exitCode = 1;
  }
}
