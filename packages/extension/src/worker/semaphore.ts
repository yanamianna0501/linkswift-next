// Transfer a released permit directly to the oldest waiter.
export class Semaphore {
  private waiting: (() => void)[] = [];

  constructor(private available: number) {}

  async run<T>(operation: () => Promise<T>) {
    if (this.available) this.available--;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await operation();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.available++;
    }
  }
}
