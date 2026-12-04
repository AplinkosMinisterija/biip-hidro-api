import { Agent, get, Server, ServerResponse } from 'http';
import { ServiceBroker } from 'moleculer';
import type { AddressInfo } from 'net';
import {
  MAX_MAP_EVENTS,
  MAX_PLANT_EVENTS,
  MAX_PLANTS,
} from '../api/read-params';
import ApiService from '../services/api.service';
import EventsService from '../services/events.service';
import PlantsService from '../services/hydroPowerPlants.service';
import SeedService from '../services/seed.service';

jest.mock('../knexfile', () => ({
  client: 'pg',
  ...require('objection').knexSnakeCaseMappers(),
}));

const FROM = '2024-03-01T00:00:00.000Z';
const TO = '2024-03-31T00:00:00.000Z';
const TIME = { $gte: FROM, $lt: TO };
const GEOMETRY = { type: 'Point', coordinates: [0, 0] };
const plants = [1, 2].map((id) => ({
  id,
  hydrostatic_id: `station-${id}`,
  name: `Stored plant ${id}`,
  upper_basin_min: 5,
  upper_basin_max: 10,
  lower_basin_min: 1,
  api_id: null,
  created_at: null,
  updated_at: null,
}));
const event = {
  id: 1,
  hydro_power_plant: 1,
  time: new Date(FROM),
  upper_basin: 6,
  lower_basin: 2,
  created_at: null as null,
  updated_at: null as null,
} as const;
const publicEvent = {
  id: 1,
  hydroPowerPlant: 1,
  time: FROM,
  upperBasin: 6,
  lowerBasin: 2,
  createdAt: null as null,
  updatedAt: null as null,
} as const;

let broker: ServiceBroker;
let base: string;
let server: Server;
let eventsService: EventsService;
let plantsService: PlantsService;
let seedService: SeedService;
let seedCount: number;
let plantRows: typeof plants;
let eventRows: (values: unknown[]) => Promise<(typeof event)[]>;
let failure: Error;

const driverQuery = jest.fn(async (sql: string, values: unknown[] = []) => {
  if (
    sql.startsWith('WITH local_day') ||
    sql.trimStart().startsWith('WITH local_day')
  ) {
    return plantRows.map((plant) => ({
      id: plant.id,
      hydrostatic_id: plant.hydrostatic_id,
      name: plant.name,
      upperBasinMin: plant.upper_basin_min,
      upperBasinMax: plant.upper_basin_max,
      lowerBasinMin: plant.lower_basin_min,
      upperBasin: plant.id === 1 ? 6 : null,
      lowerBasin: plant.id === 1 ? 2 : null,
      today: '1',
      week: '2',
      month: '3',
    }));
  }
  if (sql.includes('from "hydro_power_plants"')) {
    if (failure) throw failure;
    if (sql.startsWith('select count')) return [{ count: String(seedCount) }];
    if (sql.includes('"id" =')) {
      const plant = plantRows.find((item) => item.id === values[0]);
      if (!plant) return [];
      if (sql.includes('"name"')) return [plant];
      const { name, ...detail } = plant;
      return [detail];
    }
    return plantRows;
  }
  if (sql.includes('from "events"')) return eventRows(values);
  return [];
});

const mockFetch = jest.fn(async (input: string, _options: RequestInit) => {
  if (input.includes('he-api?'))
    return new Response(JSON.stringify({ observations: [] }));
  return new Response(
    JSON.stringify({
      features: [
        {
          properties: {
            kadastro_id: 'station-1',
            pavadinimas: 'GIS plant 1',
            he_galia: 4,
          },
          geometry: GEOMETRY,
        },
      ],
    })
  );
});

beforeAll(async () => {
  broker = new ServiceBroker({ logger: false, requestTimeout: 250 });
  const api = broker.createService(ApiService);
  api.settings.port = 0;
  api.settings.ip = '127.0.0.1';
  plantsService = broker.createService(PlantsService) as PlantsService;
  eventsService = broker.createService(EventsService) as EventsService;
  seedService = broker.createService(SeedService) as SeedService;
  await broker.start();
  server = api.server;
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hidro/api`;

  // Keep the installed adapter, Knex SQL building and result mapping. Replace the driver connection.
  for (const service of [plantsService, eventsService]) {
    const { client } = (await service.getAdapter()).client;
    client.acquireConnection = async () => ({
      query(
        { text, values }: { text: string; values: unknown[] },
        done: (error: Error, value?: object) => void
      ) {
        void driverQuery(text, values).then(
          (rows) =>
            done(null, {
              command: text.trim().split(' ')[0].toUpperCase(),
              rows,
            }),
          done
        );
      },
    });
    client.releaseConnection = async () => {};
  }
});

beforeEach(() => {
  driverQuery.mockClear();
  mockFetch.mockClear();
  failure = undefined;
  seedCount = 1;
  plantRows = plants;
  eventRows = async () => [event];
});

afterAll(async () => {
  await broker.stop();
});

const httpFetch = global.fetch;

beforeEach(() => {
  jest.spyOn(global, 'fetch').mockImplementation(mockFetch);
});

afterEach(() => {
  jest.restoreAllMocks();
});

function request(
  path: string,
  query: Record<string, string> = {},
  options?: RequestInit
) {
  return httpFetch(`${base}/${path}?${new URLSearchParams(query)}`, options);
}

function deferred<T>() {
  let resolve: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function nextServerResponse() {
  return new Promise<ServerResponse>((resolve) => {
    // Let the gateway reach admission after the request event.
    server.once('request', (_req, res) => setImmediate(() => resolve(res)));
  });
}

async function readJson(response: Response) {
  return { status: response.status, body: await response.json() };
}

const mapQuery = {
  query: JSON.stringify({ time: TIME }),
  page: '1',
  pageSize: '10',
};
const plantQuery = {
  query: JSON.stringify({ time: TIME, hydroPowerPlant: '1' }),
  'sort[]': 'time',
};

async function expectSafeError(
  response: Response,
  code: number,
  message?: string
) {
  expect(response.status).toBe(code);
  expect(await response.json()).toEqual({
    code,
    message: message ?? expect.any(String),
  });
}

test('publishes the health check and keeps broker metadata internal', async () => {
  const ping = await request('ping');
  expect(ping.status).toBe(200);
  expect(await ping.json()).toEqual({ timestamp: expect.any(Number) });
  await expectSafeError(await request('$node/health'), 404, 'Not Found');
});

test.each(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'])(
  'does not call GET aliases for %s',
  async (method) => {
    const response = await request('hydroPowerPlants/map', mapQuery, {
      method,
      headers:
        method === 'OPTIONS'
          ? { 'Access-Control-Request-Method': 'GET' }
          : undefined,
    });
    expect(response.status).toBe(404);
    if (method === 'HEAD') expect(await response.text()).toBe('');
    expect(driverQuery).not.toHaveBeenCalled();
  }
);

test.each([
  'events',
  'events/1',
  'events/count',
  'events/find',
  'events/list',
  'events/get',
  'events/resolve',
  'events/setEvents',
  'events/removeAllEntities',
  'events/findOne',
  'events/createMany',
  'hydroPowerPlants',
  'hydroPowerPlants/find/extra',
  'seed/real',
  'seed/run',
  'api/list-aliases',
  '$node/actions',
])('does not publish %s', async (path) => {
  await expectSafeError(await request(path), 404, 'Not Found');
  expect(driverQuery).not.toHaveBeenCalled();
});

test('keeps inherited database and scheduler actions protected and callable inside the broker', async () => {
  const internalActions = [
    'find',
    'list',
    'get',
    'resolve',
    'count',
    'create',
    'createMany',
    'update',
    'replace',
    'remove',
    'findOne',
    'removeAllEntities',
  ];
  for (const service of [eventsService, plantsService]) {
    for (const name of internalActions) {
      expect(service.schema.actions[name]).toMatchObject({
        visibility: 'protected',
        rest: null,
      });
    }
  }
  expect(eventsService.schema.actions.setEvents).toMatchObject({
    visibility: 'protected',
    rest: null,
  });
  expect(seedService.schema.actions.real).toMatchObject({
    visibility: 'protected',
    rest: null,
  });
  expect(seedService.schema.actions.run).toMatchObject({
    visibility: 'protected',
    rest: null,
  });
  const cron = eventsService.schema.crons[0];
  expect(cron.cronTime).toBe('*/25 * * * *');
  expect(cron.timeZone).toBe('Europe/Vilnius');
  expect(eventsService.getJob('setEvents').running).toBe(true);
  await expect(cron.onTick.call(broker)).resolves.toBe('ok');
  expect(mockFetch).toHaveBeenCalledTimes(2);
  const seeded = jest
    .spyOn(seedService, 'seedHydroPowerPlants')
    .mockResolvedValue([]);
  seedCount = 0;
  await broker.call('seed.run');
  expect(seeded).toHaveBeenCalledTimes(1);
});

test('streams the map and events as JSON arrays after their queries complete', async () => {
  for (const [path, query] of [
    ['hydroPowerPlants/map', mapQuery],
    ['events/all', plantQuery],
  ] as const) {
    const response = await request(path, query);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(
      'application/json; charset=utf-8'
    );
    expect(response.headers.get('transfer-encoding')).toBe('chunked');
    expect(await response.text()).toMatch(/^\[\{.+\}\]$/);
  }
});

test('queues a second heavy HTTP read and serves plant details alongside the first', async () => {
  const started = deferred<void>();
  const complete = deferred<void>();
  eventRows = async () => {
    started.resolve();
    await complete.promise;
    return [event];
  };
  const cleanup = new AbortController();
  const options = { signal: cleanup.signal };
  const first = request('events/all', plantQuery, options).then(readJson);
  let second: ReturnType<typeof readJson>;
  try {
    await started.promise;
    const arriving = nextServerResponse();
    second = request('hydroPowerPlants/map', mapQuery, options).then(readJson);
    await arriving;
    expect(driverQuery).not.toHaveBeenCalledWith(
      expect.stringContaining('from "hydro_power_plants"'),
      expect.anything()
    );
    expect(mockFetch).not.toHaveBeenCalled();
    await expect(
      request('hydroPowerPlants/1', {}, options).then(readJson)
    ).resolves.toEqual({
      status: 200,
      body: expect.objectContaining({ id: 1 }),
    });
    complete.resolve();
    await expect(first).resolves.toEqual({ status: 200, body: [publicEvent] });
    await expect(second).resolves.toEqual({
      status: 200,
      body: [
        expect.objectContaining({ id: 1 }),
        expect.objectContaining({ id: 2 }),
      ],
    });
  } finally {
    complete.resolve();
    cleanup.abort();
    await Promise.allSettled([first, second]);
  }
});

test('bounds the heavy read queue, removes closed clients and serves remaining reads in arrival order', async () => {
  const firstStarted = deferred<void>();
  const firstDone = deferred<void>();
  const secondStarted = deferred<void>();
  const secondDone = deferred<void>();
  const order: unknown[] = [];
  eventRows = async (values) => {
    const id = values[2];
    order.push(id);
    if (id === 1) {
      firstStarted.resolve();
      await firstDone.promise;
    }
    if (id === 2) {
      secondStarted.resolve();
      await secondDone.promise;
    }
    return [event];
  };
  const query = (id: number) => ({
    query: JSON.stringify({ time: TIME, hydroPowerPlant: id }),
  });
  const cleanup = new AbortController();
  const options = { signal: cleanup.signal };
  const originalClient = new Agent({ keepAlive: true, maxSockets: 1 });
  const originalRead = (id: number) =>
    new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const url = `${base}/events/all?${new URLSearchParams(query(id))}`;
      get(url, { agent: originalClient, ...options }, async (res) => {
        try {
          let text = '';
          for await (const chunk of res.setEncoding('utf8')) text += chunk;
          resolve({ status: res.statusCode, body: JSON.parse(text) });
        } catch (error) {
          reject(error);
        }
      }).once('error', reject);
    });

  const cancellation = new AbortController();
  const first = originalRead(1);
  const pending = [first];
  const queued = async (id: number, signal = cleanup.signal) => {
    const arrived = nextServerResponse();
    const read = request('events/all', query(id), { signal }).then(readJson);
    pending.push(read);
    const res = await arrived;
    expect(res.headersSent).toBe(false);
    return { res, read };
  };
  try {
    await firstStarted.promise;
    await queued(2);
    await queued(3);
    const { res, read } = await queued(4, cancellation.signal);
    await queued(5);
    const overflowArrival = nextServerResponse();
    const overflow = request('events/all', query(6), options).then(readJson);
    pending.push(overflow);
    expect((await overflowArrival).writableEnded).toBe(true);
    await expect(overflow).resolves.toEqual({
      status: 503,
      body: { code: 503, message: 'Too many concurrent reads' },
    });
    await expect(
      request('hydroPowerPlants/1', {}, options).then(readJson)
    ).resolves.toEqual({
      status: 200,
      body: expect.objectContaining({ id: 1 }),
    });
    expect(order).toEqual([1]);

    const closed = new Promise<void>((resolve) => res.once('close', resolve));
    cancellation.abort();
    await expect(read).rejects.toMatchObject({ name: 'AbortError' });
    await closed;
    await queued(7);

    firstDone.resolve();
    await first;
    await secondStarted.promise;
    const arrived = nextServerResponse();
    pending.push(originalRead(8));
    await arrived;
    expect(order).toEqual([1, 2]);
    secondDone.resolve();

    await expect(
      Promise.all(pending.filter((item) => item !== read && item !== overflow))
    ).resolves.toEqual(Array(6).fill({ status: 200, body: [publicEvent] }));
    expect(order).toEqual([1, 2, 3, 5, 7, 8]);
  } finally {
    cancellation.abort();
    cleanup.abort();
    firstDone.resolve();
    secondDone.resolve();
    await Promise.allSettled(pending);
    originalClient.destroy();
  }
});

test('keeps map pagination hints and groups complete, ordered series by plant', async () => {
  const response = await request('hydroPowerPlants/map', mapQuery);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual([
    expect.objectContaining({
      id: 1,
      name: 'GIS plant 1',
      geom: GEOMETRY,
      power: 4,
      events: [publicEvent],
    }),
    expect.objectContaining({ id: 2, name: 'Stored plant 2', events: [] }),
  ]);
  expect(driverQuery).toHaveBeenCalledWith(
    expect.stringContaining('order by "time" asc, "id" asc'),
    [new Date(FROM), new Date(TO), 1, 2, MAX_MAP_EVENTS + 1]
  );
});

test('keeps the table array, latest basins, count types and stored-name fallback', async () => {
  const response = await request('hydroPowerPlants/table', {
    query: '{}',
    page: '1',
    pageSize: '10',
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual([
    {
      id: 1,
      hydrostatic_id: 'station-1',
      name: 'GIS plant 1',
      upperBasin: 6,
      lowerBasin: 2,
      upperBasinMin: 5,
      upperBasinMax: 10,
      lowerBasinMin: 1,
      today: '1',
      week: '2',
      month: '3',
    },
    expect.objectContaining({
      id: 2,
      name: 'Stored plant 2',
      upperBasin: null,
      lowerBasin: null,
    }),
  ]);
  expect(driverQuery).toHaveBeenCalledWith(
    expect.stringContaining('count(*) FILTER'),
    [MAX_PLANTS + 1]
  );
});

test('looks up detail and UETK by plant ID and falls back when the feature collection is missing', async () => {
  const detail = await request('hydroPowerPlants/1');
  expect(detail.status).toBe(200);
  expect(await detail.json()).toEqual({
    id: 1,
    hydrostaticId: 'station-1',
    apiId: null,
    upperBasinMin: 5,
    upperBasinMax: 10,
    lowerBasinMin: 1,
    createdAt: null,
    updatedAt: null,
  });
  expect(mockFetch).not.toHaveBeenCalled();
  const uetk = await request('hydroPowerPlants/uetk/1');
  expect(uetk.status).toBe(200);
  expect(await uetk.json()).toMatchObject({
    id: 1,
    name: 'GIS plant 1',
    power: 4,
    geom: GEOMETRY,
  });
  mockFetch.mockResolvedValueOnce(new Response('{}'));
  const fallback = await request('hydroPowerPlants/uetk/1');
  expect(await fallback.json()).toMatchObject({
    id: 1,
    name: 'Stored plant 1',
  });
  mockFetch.mockClear();
  for (const path of ['hydroPowerPlants/99', 'hydroPowerPlants/uetk/99']) {
    await expectSafeError(
      await request(path),
      404,
      'Hydropower plant not found'
    );
  }
  expect(mockFetch).not.toHaveBeenCalled();
});

test('returns an event array for JSON queries as well as object queries with explicit paging', async () => {
  const chart = await request('events/all', plantQuery);
  expect(chart.status).toBe(200);
  expect(await chart.json()).toEqual([publicEvent]);
  expect(driverQuery).toHaveBeenCalledWith(expect.stringContaining('limit'), [
    new Date(FROM),
    new Date(TO),
    1,
    MAX_PLANT_EVENTS + 1,
  ]);
  const page = await request('events/all', {
    'query[time][$gte]': FROM,
    'query[time][$lt]': TO,
    'filter[hydroPowerPlant][$eq]': '1',
    'sort[0]': '-time',
    page: '2',
    pageSize: '3',
  });
  expect(page.status).toBe(200);
  expect(await page.json()).toEqual([publicEvent]);
  expect(driverQuery).toHaveBeenCalledWith(
    expect.stringContaining('order by "time" desc, "id" desc'),
    [new Date(FROM), new Date(TO), 1, 3, 3]
  );
});

test.each([
  '0',
  '-1',
  '1e2',
  '1.0',
  '001',
  '1%0A',
  '2147483648',
  'station-1',
  '%201',
  'NaN',
])('rejects invalid ID %s before database access', async (id) => {
  for (const path of [
    `hydroPowerPlants/${id}`,
    `hydroPowerPlants/uetk/${id}`,
  ]) {
    await expectSafeError(await request(path), 400);
  }
  expect(driverQuery).not.toHaveBeenCalled();
});

test('accepts the largest positive int32 and rejects query parameters on detail reads', async () => {
  await expectSafeError(await request('hydroPowerPlants/2147483647'), 404);
  expect(driverQuery).toHaveBeenCalledWith(
    expect.stringContaining('"id" ='),
    [2147483647, 1]
  );
  driverQuery.mockClear();
  await expectSafeError(await request('hydroPowerPlants/1', { id: '2' }), 400);
  await expectSafeError(
    await request('hydroPowerPlants/uetk/1', { populate: 'anything' }),
    400
  );
  expect(driverQuery).not.toHaveBeenCalled();
});

test.each([
  [{}, 400],
  [{ query: '{' }, 400],
  [{ query: JSON.stringify({ time: { $gte: FROM } }) }, 400],
  [
    {
      query: JSON.stringify({
        time: { $gte: '2024-02-30T00:00:00Z', $lt: TO },
      }),
    },
    400,
  ],
  [{ query: JSON.stringify({ time: { $gte: { $eq: FROM }, $lt: TO } }) }, 400],
  [{ query: JSON.stringify({ time: { ...TIME, $lte: TO } }) }, 400],
  [{ query: JSON.stringify({ time: { $gte: TO, $lt: FROM } }) }, 422],
  [{ query: JSON.stringify({ time: { $gte: FROM, $lt: FROM } }) }, 422],
  [
    {
      query: JSON.stringify({
        time: { $gte: FROM, $lt: '2024-04-01T00:00:00.001Z' },
      }),
    },
    422,
  ],
  [
    {
      ...plantQuery,
      query: JSON.stringify({ time: TIME, hydroPowerPlant: { $in: [1] } }),
    },
    400,
  ],
  [
    {
      ...plantQuery,
      query: JSON.stringify({ time: TIME, hydroPowerPlant: '2147483648' }),
    },
    400,
  ],
  [{ ...plantQuery, query: JSON.stringify({ time: TIME, stray: true }) }, 400],
  [{ ...plantQuery, filter: '{' }, 400],
  [{ ...plantQuery, filter: JSON.stringify({ hydroPowerPlant: '2' }) }, 400],
  [{ ...plantQuery, scope: 'false' }, 400],
  [{ ...plantQuery, populate: 'hydroPowerPlant' }, 400],
  [{ ...plantQuery, limit: '1' }, 400],
  [{ ...plantQuery, page: '0' }, 400],
  [{ ...plantQuery, page: '1001' }, 422],
  [{ ...plantQuery, pageSize: '1001' }, 400],
  [{ ...plantQuery, 'sort[]': 'upperBasin' }, 400],
] as [Record<string, string>, number][])(
  'rejects invalid events query %j',
  async (query, code) => {
    await expectSafeError(await request('events/all', query), code);
    expect(driverQuery).not.toHaveBeenCalled();
  }
);

test('validates map and table inputs before accessing the database', async () => {
  await expectSafeError(await request('hydroPowerPlants/map'), 400);
  await expectSafeError(
    await request('hydroPowerPlants/map', { ...mapQuery, pageSize: '1.5' }),
    400
  );
  await expectSafeError(
    await request('hydroPowerPlants/map', {
      query: JSON.stringify({ time: TIME, fields: ['id'] }),
    }),
    400
  );
  await expectSafeError(
    await request('hydroPowerPlants/table', { pageSize: '0' }),
    400
  );
  await expectSafeError(
    await request('hydroPowerPlants/table', { query: '{' }),
    400
  );
  await expectSafeError(
    await request('hydroPowerPlants/table', {
      query: JSON.stringify({ ignored: true }),
    }),
    400
  );
  expect(driverQuery).not.toHaveBeenCalled();
});

test('rejects malformed encoding, JSON and action validation errors with safe bodies', async () => {
  await expectSafeError(
    await httpFetch(`${base}/events/all?query=%E0%A4`),
    400
  );
  await expectSafeError(
    await httpFetch(`${base}/hydroPowerPlants/%E0%A4`),
    400,
    'Bad Request'
  );
  await expectSafeError(
    await request('ping', { syntheticField: 'synthetic-value' }),
    422,
    'Unprocessable Entity'
  );
  const response = await import('http').then(
    ({ request }) =>
      new Promise<number>((resolve, reject) => {
        const req = request(
          `${base}/events/all`,
          {
            method: 'GET',
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': 1,
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          }
        );
        req.on('error', reject);
        req.end('{');
      })
  );
  expect(response).toBe(400);
  expect(driverQuery).not.toHaveBeenCalled();
});

test.each([400, 404, 422, 500])(
  'redacts driver errors with HTTP status %s',
  async (status) => {
    failure = Object.assign(new Error('synthetic detail'), {
      status,
      data: { bindings: ['synthetic'] },
    });
    await expectSafeError(
      await request('hydroPowerPlants/1'),
      status,
      {
        400: 'Bad Request',
        404: 'Not Found',
        422: 'Unprocessable Entity',
        500: 'Internal Server Error',
      }[status]
    );
  }
);

test('returns complete event arrays above the default page size and rejects cap plus one', async () => {
  eventRows = async () => Array(96 * 30).fill(event);
  const complete = await request('events/all', plantQuery);
  expect(complete.status).toBe(200);
  expect((await complete.json()).length).toBe(2_880);
  eventRows = async () => Array(MAX_PLANT_EVENTS + 1).fill(event);
  await expectSafeError(await request('events/all', plantQuery), 422);
  eventRows = async () => Array(MAX_MAP_EVENTS + 1).fill(event);
  await expectSafeError(await request('hydroPowerPlants/map', mapQuery), 422);
  expect(mockFetch).not.toHaveBeenCalled();
});

test('rejects map and table plant cap plus one', async () => {
  plantRows = Array(MAX_PLANTS + 1).fill(plants[0]);
  for (const [path, query] of [
    ['hydroPowerPlants/map', mapQuery],
    ['hydroPowerPlants/table', {}],
  ] as const) {
    await expectSafeError(await request(path, query), 422);
  }
  expect(driverQuery).not.toHaveBeenCalledWith(
    expect.stringContaining('from "events"'),
    expect.anything()
  );
  expect(mockFetch).not.toHaveBeenCalled();
});

test('bounds both declared and streamed GIS body bytes and the feature count', async () => {
  mockFetch.mockResolvedValueOnce(
    new Response('{}', { headers: { 'Content-Length': String(2_097_153) } })
  );
  await expectSafeError(
    await request('hydroPowerPlants/uetk/1'),
    502,
    'GIS response exceeds the size limit'
  );
  mockFetch.mockResolvedValueOnce(new Response(new Uint8Array(2_097_153)));
  await expectSafeError(
    await request('hydroPowerPlants/uetk/1'),
    502,
    'GIS response exceeds the size limit'
  );
  mockFetch.mockResolvedValueOnce(
    new Response(JSON.stringify({ features: Array(MAX_PLANTS + 1).fill(null) }))
  );
  await expectSafeError(
    await request('hydroPowerPlants/uetk/1'),
    502,
    'Invalid GIS feature collection'
  );
});

test('keeps ping responsive and serves a queued read after stalled GIS reads time out', async () => {
  let arrivals = 0;
  let entered: () => void;
  const enteredGis = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const signals: AbortSignal[] = [];
  const defaultFetch = mockFetch.getMockImplementation();
  mockFetch.mockImplementation(async (_url, { signal }) => {
    signals.push(signal);
    if (++arrivals === 2) entered();
    return new Response(
      new ReadableStream({
        start(controller) {
          signal.addEventListener(
            'abort',
            () => controller.error(new Error('synthetic stalled body')),
            { once: true }
          );
        },
      })
    );
  });
  const cleanup = new AbortController();
  const options = { signal: cleanup.signal };
  const first = request('hydroPowerPlants/uetk/1', {}, options).then(readJson);
  const second = request('hydroPowerPlants/uetk/2', {}, options).then(readJson);
  let queued: ReturnType<typeof readJson>;
  try {
    await enteredGis;
    const arrived = nextServerResponse();
    queued = request('events/all', plantQuery, options).then(readJson);
    await arrived;
    await expect(request('ping', {}, options).then(readJson)).resolves.toEqual({
      status: 200,
      body: { timestamp: expect.any(Number) },
    });
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
    expect(driverQuery).not.toHaveBeenCalledWith(
      expect.stringContaining('from "events"'),
      expect.anything()
    );
    await expect(Promise.all([first, second])).resolves.toEqual(
      Array(2).fill({
        status: 504,
        body: { code: 504, message: 'GIS request timed out' },
      })
    );
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    await expect(queued).resolves.toEqual({ status: 200, body: [publicEvent] });
  } finally {
    cleanup.abort();
    await Promise.allSettled([first, second, queued]);
    mockFetch.mockImplementation(defaultFetch);
  }
}, 10_000);
