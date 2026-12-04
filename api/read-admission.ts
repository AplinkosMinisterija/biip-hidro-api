import { ReadError } from './read-params';

const MAX_ACTIVE_READS = 2;
const MAX_WAITING_READS = 4;
const QUEUE_DEADLINE_MS = 25_000;
const RESPONSE_DEADLINE_MS = 25_000;

interface ReadResponse {
  destroyed: boolean;
  writableEnded: boolean;
  destroy(): void;
  once(event: 'finish' | 'close', listener: () => void): void;
  removeListener(event: 'finish' | 'close', listener: () => void): void;
}

interface WaitingRead {
  heavy: boolean;
  admit: () => void;
}

export class ReadAdmission {
  private activeReads = 0;
  private heavyActive = false;
  private readonly waiting: WaitingRead[] = [];

  async run<T>(heavy: boolean, res: ReadResponse, call: () => Promise<T>) {
    const release = await this.acquire(heavy, res);
    if (!release) return;
    if (res.destroyed || res.writableEnded) {
      release();
      return;
    }

    let responseDone = false;
    let actionSettled = false;
    const timer = setTimeout(() => res.destroy(), RESPONSE_DEADLINE_MS);
    const onResponseDone = () => {
      responseDone = true;
      clearTimeout(timer);
      res.removeListener('finish', onResponseDone);
      res.removeListener('close', onResponseDone);
      if (actionSettled) release();
    };
    res.once('finish', onResponseDone);
    res.once('close', onResponseDone);
    try {
      return await call();
    } finally {
      // The action may still hold result rows after the client disconnects.
      actionSettled = true;
      if (responseDone) release();
    }
  }

  private canAdmit(heavy: boolean) {
    return this.activeReads < MAX_ACTIVE_READS && (!heavy || !this.heavyActive);
  }

  private reserve(heavy: boolean) {
    this.activeReads++;
    if (heavy) this.heavyActive = true;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeReads--;
      if (heavy) this.heavyActive = false;

      // Fill eligible slots before another request can claim them.
      let next: WaitingRead;
      while ((next = this.waiting.find(({ heavy }) => this.canAdmit(heavy)))) {
        next.admit();
      }
    };
  }

  private acquire(heavy: boolean, res: ReadResponse) {
    if (res.destroyed || res.writableEnded) return;
    if (this.canAdmit(heavy)) return this.reserve(heavy);
    if (this.waiting.length >= MAX_WAITING_READS) {
      throw new ReadError('Too many concurrent reads', 503);
    }

    return new Promise<(() => void) | undefined>((resolve, reject) => {
      const deadline = performance.now() + QUEUE_DEADLINE_MS;
      const remove = () => {
        const index = this.waiting.indexOf(waiter);
        if (index >= 0) this.waiting.splice(index, 1);
        clearTimeout(timer);
        res.removeListener('close', disconnect);
      };
      const disconnect = () => {
        remove();
        resolve(undefined);
      };
      const expire = () => {
        remove();
        reject(new ReadError('Read queue wait timed out', 503));
      };
      const waiter: WaitingRead = {
        heavy,
        admit: () => {
          if (res.destroyed || res.writableEnded) return disconnect();
          if (performance.now() >= deadline) return expire();
          remove();
          resolve(this.reserve(heavy));
        },
      };
      const timer = setTimeout(expire, QUEUE_DEADLINE_MS);
      this.waiting.push(waiter);
      res.once('close', disconnect);
    });
  }
}
