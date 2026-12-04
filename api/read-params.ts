import { Errors } from 'moleculer';
import moment from 'moment';

export const MAX_PLANTS = 1_000;
export const MAX_MAP_EVENTS = 300_000;
export const MAX_PLANT_EVENTS = 10_000;
export const MAX_PAGE_SIZE = 1_000;
const MAX_INT32 = 2_147_483_647;
const MAX_RANGE_MS = 31 * 24 * 60 * 60 * 1_000;

export class ReadError extends Errors.MoleculerClientError {
  constructor(message: string, code = 400) {
    super(message, code, 'PUBLIC_READ_ERROR');
  }
}

type Params = Record<string, unknown>;

export function readParams(value: unknown, keys: string[]): Params {
  if (
    !value ||
    typeof value !== 'object' ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
    Object.keys(value).some((key) => !keys.includes(key))
  ) {
    throw new ReadError('Invalid request parameters');
  }
  return value as Params;
}

function readObject(value: unknown, keys: string[]): Params {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      throw new ReadError('Invalid JSON query parameter');
    }
  }
  return readParams(value, keys);
}

function positiveInteger(value: unknown, max: number, label: string): number {
  const number = typeof value === 'string' ? Number(value) : value;
  if (
    typeof number !== 'number' ||
    !Number.isInteger(number) ||
    number < 1 ||
    number > max ||
    (typeof value === 'string' && value !== String(number))
  ) {
    throw new ReadError(`Invalid ${label}`);
  }
  return number;
}

export function plantId(value: unknown): number {
  return positiveInteger(value, MAX_INT32, 'hydropower plant ID');
}

export interface TimeRange {
  from: Date;
  to: Date;
}

function readTimestamp(value: unknown): Date {
  if (
    typeof value !== 'string' ||
    !/^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-](?:0\d|1\d|2[0-3]):[0-5]\d)$/.test(
      value
    )
  ) {
    throw new ReadError('Expected an ISO timestamp with a time zone');
  }
  const parsed = moment.parseZone(value, moment.ISO_8601, true);
  if (!parsed.isValid()) {
    throw new ReadError('Invalid timestamp');
  }
  return parsed.toDate();
}

function dateRange(start: unknown, end: unknown): TimeRange {
  const from = readTimestamp(start);
  const to = readTimestamp(end);
  const span = to.getTime() - from.getTime();
  if (span <= 0 || span > MAX_RANGE_MS) {
    throw new ReadError(
      'Expected an increasing time range of at most 31 days',
      422
    );
  }
  return { from, to };
}

function readTime(value: unknown): TimeRange {
  const time = readParams(value, ['$gte', '$lt']);
  return dateRange(time.$gte, time.$lt);
}

function readPage(params: Params) {
  const page =
    params.page === undefined
      ? 1
      : positiveInteger(params.page, MAX_MAP_EVENTS, 'page');
  const pageSize =
    params.pageSize === undefined
      ? 10
      : positiveInteger(params.pageSize, MAX_PAGE_SIZE, 'pageSize');
  return { page, pageSize };
}

export function mapParams(value: unknown): TimeRange {
  const params = readParams(value, ['query', 'page', 'pageSize']);
  readPage(params);
  return readTime(readObject(params.query, ['time']).time);
}

export function tableParams(value: unknown) {
  const params = readParams(value, ['query', 'page', 'pageSize']);
  readPage(params);
  if (params.query !== undefined) {
    const query = readObject(params.query, ['dateFrom', 'dateTo']);
    if (Object.keys(query).length) dateRange(query.dateFrom, query.dateTo);
  }
}

function plantFilter(value: unknown): number | undefined {
  if (value === undefined) return;
  if (value && typeof value === 'object') {
    return plantId(readParams(value, ['$eq']).$eq);
  }
  return plantId(value);
}

export function eventParams(value: unknown) {
  const params = readParams(value, [
    'query',
    'filter',
    'sort',
    'page',
    'pageSize',
  ]);
  const query = readObject(params.query, ['time', 'hydroPowerPlant']);
  const time = readTime(query.time);
  const filter =
    params.filter === undefined
      ? {}
      : readObject(params.filter, ['hydroPowerPlant']);
  const queryPlant = plantFilter(query.hydroPowerPlant);
  const filterPlant = plantFilter(filter.hydroPowerPlant);
  if (
    queryPlant !== undefined &&
    filterPlant !== undefined &&
    queryPlant !== filterPlant
  ) {
    throw new ReadError('Conflicting hydropower plant filters');
  }
  const id = queryPlant ?? filterPlant;
  const cap = id === undefined ? MAX_MAP_EVENTS : MAX_PLANT_EVENTS;

  const sort =
    Array.isArray(params.sort) && params.sort.length === 1
      ? params.sort[0]
      : params.sort;
  if (params.sort !== undefined && sort !== 'time' && sort !== '-time') {
    throw new ReadError('Invalid event sort');
  }

  const paged = params.page !== undefined || params.pageSize !== undefined;
  const { page, pageSize } = readPage(params);
  const offset = (page - 1) * pageSize;
  if (paged && offset + pageSize > cap) {
    throw new ReadError('Requested page exceeds the event read limit', 422);
  }
  return {
    time,
    id,
    descending: sort === '-time',
    cap,
    page: paged ? { offset, size: pageSize } : undefined,
  };
}
