import { Readable } from 'stream';

const CHUNK_SIZE = 16 * 1024;

function* arrayParts(
  rows: Record<string, unknown>[],
  nestedEvents: boolean
): Generator<string> {
  yield '[';
  let separator = '';
  for (const row of rows) {
    yield separator;
    if (nestedEvents) {
      const { events, ...plant } = row;
      yield JSON.stringify(plant).slice(0, -1) + ',"events":';
      yield* arrayParts(events as Record<string, unknown>[], false);
      yield '}';
    } else {
      yield JSON.stringify(row);
    }
    separator = ',';
  }
  yield ']';
}

// The queries have already checked the complete result size before headers are sent.
export function streamReadArray(
  rows: Record<string, unknown>[],
  nestedEvents: boolean
) {
  function* chunks() {
    let chunk = '';
    for (const part of arrayParts(rows, nestedEvents)) {
      chunk += part;
      if (chunk.length >= CHUNK_SIZE) {
        yield chunk;
        chunk = '';
      }
    }
    if (chunk) yield chunk;
  }
  return Readable.from(chunks(), {
    objectMode: false,
    highWaterMark: CHUNK_SIZE,
  });
}
