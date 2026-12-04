import { EventEmitter } from 'events';
import { ReadAdmission } from '../api/read-admission';

class TestResponse extends EventEmitter {
  destroyed = false;
  writableEnded = false;

  destroy() {
    this.destroyed = true;
    this.emit('close');
  }

  finish() {
    this.writableEnded = true;
    this.emit('finish');
  }
}

let admission: ReadAdmission;
let responses: TestResponse[];
let reads: Promise<unknown>[];

beforeEach(() => {
  jest.useFakeTimers();
  admission = new ReadAdmission();
  responses = [];
  reads = [];
});

afterEach(async () => {
  try {
    for (const response of responses) response.destroy();
    await Promise.allSettled(reads);
  } finally {
    jest.useRealTimers();
  }
});

function read(heavy: boolean, action: () => Promise<string>) {
  const response = new TestResponse();
  const result = admission.run(heavy, response, action);
  void result.catch(() => {});
  responses.push(response);
  reads.push(result);
  return { response, result };
}

test('excludes a second heavy action until the first response finishes', async () => {
  const first = read(true, async () => 'first');
  await expect(first.result).resolves.toBe('first');
  let started = false;
  const waiting = read(true, async () => {
    started = true;
    return 'second';
  });
  // Two light submissions exercise both eligibility and the total active limit.
  const light = read(false, async () => 'detail');
  let tableStarted = false;
  const table = read(false, async () => {
    tableStarted = true;
    return 'table';
  });
  await expect(light.result).resolves.toBe('detail');
  expect(started).toBe(false);
  expect(tableStarted).toBe(false);
  light.response.finish();
  await expect(table.result).resolves.toBe('table');
  expect(started).toBe(false);
  first.response.finish();
  await expect(waiting.result).resolves.toBe('second');
  waiting.response.finish();
  table.response.finish();
  expect(jest.getTimerCount()).toBe(0);
});

test('expires a queued read after 25 seconds while a closed active read is still settling', async () => {
  let finishAction: (value: string) => void;
  const action = new Promise<string>((resolve) => {
    finishAction = resolve;
  });
  const first = read(true, () => action);
  try {
    await jest.advanceTimersByTimeAsync(5_000);
    const waiting = read(true, async () => 'expired action');
    const timeout = expect(waiting.result).rejects.toMatchObject({ code: 503 });
    await jest.advanceTimersByTimeAsync(20_000);
    expect(first.response.destroyed).toBe(true);
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(4_999);
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(1);
    await timeout;
    expect(waiting.response.listenerCount('close')).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
    const next = read(true, async () => 'recovered');
    expect(jest.getTimerCount()).toBe(1);
    finishAction('done');
    await expect(next.result).resolves.toBe('recovered');
    next.response.finish();
  } finally {
    finishAction('done');
  }
});

test('gives a queued read its own 25-second active response deadline after admission', async () => {
  const first = read(true, async () => 'first');
  await first.result;
  const waiting = read(true, async () => 'second');
  await jest.advanceTimersByTimeAsync(24_000);
  first.response.finish();
  await expect(waiting.result).resolves.toBe('second');
  await jest.advanceTimersByTimeAsync(24_999);
  expect(waiting.response.destroyed).toBe(false);
  await jest.advanceTimersByTimeAsync(1);
  expect(waiting.response.destroyed).toBe(true);
  expect(waiting.response.listenerCount('finish')).toBe(0);
  expect(waiting.response.listenerCount('close')).toBe(0);
  expect(jest.getTimerCount()).toBe(0);
});

test('expires a waiter when a slot opens at the queue deadline', async () => {
  const first = read(true, async () => 'first');
  await first.result;
  const waiting = read(true, async () => 'unexpected work');
  const timeout = expect(waiting.result).rejects.toMatchObject({ code: 503 });
  await jest.advanceTimersByTimeAsync(25_000);
  expect(first.response.destroyed).toBe(true);
  await timeout;
  expect(waiting.response.listenerCount('close')).toBe(0);
  expect(jest.getTimerCount()).toBe(0);
});

test('retains the slot after an action error until the response closes', async () => {
  const failed = read(true, async () => {
    throw new Error('synthetic read failure');
  });
  await expect(failed.result).rejects.toThrow('synthetic read failure');
  let started = false;
  const waiting = read(true, async () => {
    started = true;
    return 'recovered';
  });
  await jest.advanceTimersByTimeAsync(0);
  expect(started).toBe(false);
  failed.response.destroy();
  await expect(waiting.result).resolves.toBe('recovered');
  waiting.response.finish();
  expect(failed.response.listenerCount('finish')).toBe(0);
  expect(failed.response.listenerCount('close')).toBe(0);
  expect(jest.getTimerCount()).toBe(0);
});

test('reserves the slot before resuming the waiter and skips work if its response closes', async () => {
  const first = read(true, async () => 'first');
  await first.result;
  const interrupted = read(true, async () => 'unexpected work');
  const next = read(true, async () => 'next');
  first.response.finish();
  interrupted.response.destroy();
  let newcomerStarted = false;
  const newcomer = read(true, async () => {
    newcomerStarted = true;
    return 'newcomer';
  });
  await expect(interrupted.result).resolves.toBeUndefined();
  await expect(next.result).resolves.toBe('next');
  expect(newcomerStarted).toBe(false);
  next.response.finish();
  await expect(newcomer.result).resolves.toBe('newcomer');
  newcomer.response.finish();
  expect(jest.getTimerCount()).toBe(0);
});
