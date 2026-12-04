import { knex, Knex } from 'knex';
import { ServiceBroker } from 'moleculer';
import type { AddressInfo } from 'net';
import ApiService from '../services/api.service';
import EventsService from '../services/events.service';
import PlantsService from '../services/hydroPowerPlants.service';

jest.mock('../knexfile', () => {
  const port = process.env.HYDRO_TEST_PG_PORT;
  if (
    port &&
    (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535)
  ) {
    throw new Error('HYDRO_TEST_PG_PORT must be a loopback PostgreSQL port');
  }
  return {
    client: 'pg',
    ...(port
      ? {
          connection: {
            host: '127.0.0.1',
            port: Number(port),
            database: 'hidro_api_test',
            user: 'hidro_api_test',
            password: 'synthetic-fixtures',
          },
        }
      : {}),
    migrations: { directory: './database/migrations' },
    pool: {
      afterCreate(
        connection: {
          query: (sql: string, callback: (error: Error) => void) => void;
        },
        done: (error: Error, value: unknown) => void
      ) {
        connection.query("SET TIME ZONE 'America/Los_Angeles'", (error) =>
          done(error, connection)
        );
      },
    },
    ...require('objection').knexSnakeCaseMappers(),
  };
});

const runPostgres = process.env.HYDRO_TEST_PG_PORT ? describe : describe.skip;

runPostgres('public reads with synthetic PostgreSQL rows', () => {
  let db: Knex;
  let broker: ServiceBroker;
  let base: string;
  let today: Date;
  let tomorrow: Date;
  let week: Date;
  let month: Date;
  const httpFetch = global.fetch;
  const shift = (date: Date, ms: number) => new Date(date.getTime() + ms);

  beforeAll(async () => {
    db = knex(require('../knexfile'));
    await db.migrate.latest();
    const { rows } = await db.raw(`
      SELECT
        ((d + interval '1 day') AT TIME ZONE 'Europe/Vilnius') AS tomorrow,
        (d::timestamp AT TIME ZONE 'Europe/Vilnius') AS today,
        ((d - interval '1 week') AT TIME ZONE 'Europe/Vilnius') AS week,
        ((d - interval '1 month') AT TIME ZONE 'Europe/Vilnius') AS month
      FROM (SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Vilnius')::date AS d) local_day
    `);
    ({ today, tomorrow, week, month } = rows[0]);
    await db('hydroPowerPlants').insert([
      {
        id: 1,
        name: 'Synthetic plant',
        hydrostaticId: 'test-101',
        upperBasinMin: 5,
        upperBasinMax: 10,
        lowerBasinMin: 1,
      },
      { id: 2, name: 'No observations', hydrostaticId: 'test-102' },
    ]);
    await db('events').insert([
      {
        id: 1,
        hydroPowerPlantId: 1,
        time: today,
        upperBasin: 11,
        lowerBasin: 2,
      },
      {
        id: 2,
        hydroPowerPlantId: 1,
        time: shift(tomorrow, -1),
        upperBasin: 7,
        lowerBasin: 0,
      },
      {
        id: 3,
        hydroPowerPlantId: 1,
        time: tomorrow,
        upperBasin: 11,
        lowerBasin: 2,
      },
      {
        id: 4,
        hydroPowerPlantId: 1,
        time: shift(today, -1),
        upperBasin: 4,
        lowerBasin: 2,
      },
      { id: 5, hydroPowerPlantId: 1, time: week, upperBasin: 4, lowerBasin: 2 },
      {
        id: 6,
        hydroPowerPlantId: 1,
        time: shift(week, -1),
        upperBasin: 4,
        lowerBasin: 2,
      },
      {
        id: 7,
        hydroPowerPlantId: 1,
        time: month,
        upperBasin: 4,
        lowerBasin: 2,
      },
      {
        id: 8,
        hydroPowerPlantId: 1,
        time: shift(month, -1),
        upperBasin: 17,
        lowerBasin: 2,
      },
      {
        id: 9,
        hydroPowerPlantId: 1,
        time: today,
        upperBasin: 5,
        lowerBasin: 1,
      },
      {
        id: 10,
        hydroPowerPlantId: 1,
        time: today,
        upperBasin: null,
        lowerBasin: null,
      },
      {
        id: 11,
        hydroPowerPlantId: 1,
        time: today,
        upperBasin: 4,
        lowerBasin: 2,
        deletedAt: today,
      },
      {
        id: 12,
        hydroPowerPlantId: 1,
        time: shift(month, -2),
        upperBasin: 14,
        lowerBasin: 4,
      },
    ]);

    jest
      .spyOn(global, 'fetch')
      .mockImplementation(async () => new Response('{"features":[]}'));
    broker = new ServiceBroker({ logger: false, requestTimeout: 250 });
    const api = broker.createService(ApiService);
    api.settings.port = 0;
    api.settings.ip = '127.0.0.1';
    broker.createService(PlantsService);
    broker.createService(EventsService);
    await broker.start();
    base = `http://127.0.0.1:${
      (api.server.address() as AddressInfo).port
    }/hidro/api`;
  });

  afterAll(async () => {
    await broker?.stop();
    await db?.destroy();
    jest.restoreAllMocks();
  });

  test('aggregates Vilnius windows and uses the highest observation ID for latest readings', async () => {
    const response = await httpFetch(
      `${base}/hydroPowerPlants/table?page=1&pageSize=10`
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      {
        id: 2,
        hydrostatic_id: 'test-102',
        name: 'No observations',
        upperBasinMin: null,
        upperBasinMax: null,
        lowerBasinMin: null,
        upperBasin: null,
        lowerBasin: null,
        today: '0',
        week: '0',
        month: '0',
      },
      {
        id: 1,
        hydrostatic_id: 'test-101',
        name: 'Synthetic plant',
        upperBasinMin: 5,
        upperBasinMax: 10,
        lowerBasinMin: 1,
        upperBasin: 14,
        lowerBasin: 4,
        today: '3',
        week: '5',
        month: '7',
      },
    ]);
  });

  function eventQuery() {
    return new URLSearchParams({
      query: JSON.stringify({
        hydroPowerPlant: '1',
        time: { $gte: today.toISOString(), $lt: tomorrow.toISOString() },
      }),
      'sort[]': 'time',
    });
  }

  test('uses the installed adapter for complete half-open event reads in stable order', async () => {
    const response = await httpFetch(`${base}/events/all?${eventQuery()}`);
    expect(response.status).toBe(200);
    const rows = await response.json();
    expect(rows.map((row: { id: number }) => row.id)).toEqual([1, 9, 10, 2]);
    expect(rows[0]).toEqual({
      id: 1,
      hydroPowerPlant: 1,
      time: today.toISOString(),
      upperBasin: 11,
      lowerBasin: 2,
      createdAt: null,
      updatedAt: null,
    });
  });

  test('PostgreSQL cancels a blocked read and the pool recovers', async () => {
    const lock = await db.transaction();
    try {
      await lock.raw('LOCK TABLE events IN ACCESS EXCLUSIVE MODE');
      const response = await httpFetch(`${base}/events/all?${eventQuery()}`);
      expect(response.status).toBe(504);
      expect(await response.json()).toEqual({
        code: 504,
        message: 'Gateway Timeout',
      });
    } finally {
      await lock.rollback();
    }
    const response = await httpFetch(`${base}/events/all?${eventQuery()}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toHaveLength(4);
  }, 10_000);
  test('retains the stored name from an internal plant creation for GIS fallback', async () => {
    await db.raw(
      "SELECT setval(pg_get_serial_sequence('hydro_power_plants', 'id'), 2)"
    );
    const plant = await broker.call<
      { id: number },
      { hydrostaticId: string; name: string }
    >('hydroPowerPlants.create', {
      hydrostaticId: 'test-103',
      name: 'New synthetic plant',
    });
    const response = await httpFetch(
      `${base}/hydroPowerPlants/uetk/${plant.id}`
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      name: 'New synthetic plant',
    });
  });

  test('returns a complete 30-day map for 100 plants at 15-minute intervals', async () => {
    await db.raw(`
      INSERT INTO hydro_power_plants (id, name, hydrostatic_id)
      SELECT plant, 'Synthetic ' || plant, 'chart-' || plant FROM generate_series(100, 199) plant
    `);
    await db.raw(`
      INSERT INTO events (id, hydro_power_plant_id, time, upper_basin, lower_basin)
      SELECT 1000 + (plant - 100) * 2880 + slot, plant,
             '2024-01-01T00:00:00Z'::timestamptz + slot * interval '15 minutes', 7, 2
      FROM generate_series(100, 199) plant CROSS JOIN generate_series(0, 2879) slot
    `);
    const query = new URLSearchParams({
      query: JSON.stringify({
        time: { $gte: '2024-01-01T00:00:00Z', $lt: '2024-01-31T00:00:00Z' },
      }),
      page: '1',
      pageSize: '10',
    });
    const response = await httpFetch(`${base}/hydroPowerPlants/map?${query}`);
    expect(response.status).toBe(200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const field = '"hydroPowerPlant":';
    let tail = '';
    let count = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = tail + decoder.decode(value, { stream: true });
      let offset = chunk.indexOf(field);
      while (offset !== -1) {
        count++;
        offset = chunk.indexOf(field, offset + field.length);
      }
      tail = chunk.slice(1 - field.length);
    }
    expect(tail.endsWith(']')).toBe(true);
    expect(count).toBe(288_000);
  }, 30_000);
});
