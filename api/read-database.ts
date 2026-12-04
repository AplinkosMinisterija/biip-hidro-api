import type { Knex } from 'knex';
import { MAX_PLANTS, ReadError, TimeRange } from './read-params';

// A server-side limit also cancels statements waiting for locks.
export async function readTransaction<T>(
  client: Knex,
  read: (trx: Knex.Transaction) => Promise<T>
): Promise<T> {
  return client.transaction(
    async (trx) => {
      await trx.raw("SET LOCAL statement_timeout = '4s'");
      return read(trx);
    },
    { readOnly: true, isolationLevel: 'repeatable read' }
  );
}

export function boundedRows<T>(rows: T[], cap: number): T[] {
  if (rows.length > cap) {
    throw new ReadError(
      'Result exceeds the row limit. Request a smaller range.',
      422
    );
  }
  return rows;
}

export function plantsQuery(trx: Knex.Transaction) {
  return trx('hydroPowerPlants')
    .select(
      'id',
      'hydrostaticId',
      'apiId',
      'upperBasinMax',
      'upperBasinMin',
      'lowerBasinMin',
      'createdAt',
      'updatedAt'
    )
    .whereNull('deletedAt');
}

export interface PublicEvent {
  id: number;
  time: Date;
  hydroPowerPlant: number;
  upperBasin: number | null;
  lowerBasin: number | null;
  createdAt: Date | null;
  updatedAt: Date | null;
}

export function eventsQuery(
  trx: Knex.Transaction,
  time: TimeRange,
  descending = false
) {
  const direction = descending ? 'desc' : 'asc';
  return trx<PublicEvent>('events')
    .select(
      'id',
      'time',
      'upperBasin',
      'lowerBasin',
      'createdAt',
      'updatedAt',
      { hydroPowerPlant: 'hydroPowerPlantId' }
    )
    .whereNull('deletedAt')
    .where('time', '>=', time.from)
    .where('time', '<', time.to)
    .orderBy('time', direction)
    .orderBy('id', direction);
}

export interface TablePlant {
  id: number;
  hydrostatic_id: string;
  name: string | null;
  upperBasin: number | null;
  lowerBasin: number | null;
  upperBasinMax: number | null;
  upperBasinMin: number | null;
  lowerBasinMin: number | null;
  today: string;
  week: string;
  month: string;
}

export async function tablePlants(
  trx: Knex.Transaction
): Promise<TablePlant[]> {
  // Count windows use Vilnius calendar dates. The latest readings are from the highest event ID.
  const { rows } = await trx.raw<{ rows: TablePlant[] }>(
    `
    WITH local_day AS (
      SELECT date_trunc('day', CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Vilnius') AS start
    ), bounds AS (
      SELECT start AT TIME ZONE 'Europe/Vilnius' AS today,
             (start - interval '1 week') AT TIME ZONE 'Europe/Vilnius' AS week,
             (start - interval '1 month') AT TIME ZONE 'Europe/Vilnius' AS month,
             (start + interval '1 day') AT TIME ZONE 'Europe/Vilnius' AS tomorrow
      FROM local_day
    ), plants AS (
      SELECT id, hydrostatic_id, name, upper_basin_max, upper_basin_min, lower_basin_min
      FROM hydro_power_plants
      ORDER BY name, id
      LIMIT ?
    )
    SELECT p.id, p.hydrostatic_id, p.name,
           p.upper_basin_max AS "upperBasinMax", p.upper_basin_min AS "upperBasinMin",
           p.lower_basin_min AS "lowerBasinMin", latest.upper_basin AS "upperBasin",
           latest.lower_basin AS "lowerBasin", counts.today, counts.week, counts.month
    FROM plants p
    CROSS JOIN bounds b
    CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE e.time >= b.today) AS today,
             count(*) FILTER (WHERE e.time >= b.week) AS week,
             count(*) AS month
      FROM events e
      WHERE e.hydro_power_plant_id = p.id AND e.time >= b.month AND e.time < b.tomorrow
        AND (e.upper_basin NOT BETWEEN p.upper_basin_min AND p.upper_basin_max
             OR e.lower_basin < p.lower_basin_min)
    ) counts
    LEFT JOIN LATERAL (
      SELECT e.upper_basin, e.lower_basin
      FROM events e
      WHERE e.hydro_power_plant_id = p.id
      ORDER BY e.id DESC LIMIT 1
    ) latest ON true
    ORDER BY p.name, p.id
  `,
    [MAX_PLANTS + 1]
  );
  return boundedRows(rows, MAX_PLANTS);
}
