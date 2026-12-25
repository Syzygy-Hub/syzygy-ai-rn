/**
 * An async iterator fed by callbacks. Unlike an async generator, `return()` takes effect at
 * once, even while a `next()` call is waiting.
 */
export class EventQueue<T> implements AsyncIterableIterator<T> {
  private readonly values: T[] = [];
  private readonly waiting: {
    resolve: (result: IteratorResult<T>) => void;
    reject: (error: unknown) => void;
  }[] = [];
  private ended = false;
  private failure?: { error: unknown };
  private cancel?: () => void;
  private started = false;

  /** `start` runs on the first `next()` and returns a function that cancels the work. */
  constructor(private readonly start: (queue: EventQueue<T>) => () => void) {}

  push(value: T): void {
    if (this.ended) return;
    const next = this.waiting.shift();
    if (next) next.resolve({ done: false, value });
    else this.values.push(value);
  }

  end(): void {
    this.ended = true;
    for (const next of this.waiting.splice(0)) next.resolve({ done: true, value: undefined });
  }

  /**
   * Ends the iteration with an error. Events already received are read first, unless
   * `discard` is set.
   */
  fail(error: unknown, discard = false): void {
    if (this.ended) return;
    this.ended = true;
    if (discard) this.values.length = 0;
    const next = this.waiting.shift();
    if (next) next.reject(error);
    else this.failure = { error };
    this.end();
  }

  next(): Promise<IteratorResult<T>> {
    if (!this.started && !this.ended) {
      this.started = true;
      this.cancel = this.start(this);
    }
    if (this.values.length > 0) {
      return Promise.resolve({ done: false, value: this.values.shift() as T });
    }
    if (this.failure) {
      const { error } = this.failure;
      this.failure = undefined;
      return Promise.reject(error);
    }
    if (this.ended) return Promise.resolve({ done: true, value: undefined });
    return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
  }

  return(): Promise<IteratorResult<T>> {
    this.values.length = 0;
    this.failure = undefined;
    this.end();
    this.cancel?.();
    return Promise.resolve({ done: true, value: undefined });
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<T> {
    return this;
  }
}
