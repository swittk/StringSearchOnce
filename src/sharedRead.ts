import { addAbortListener } from 'node:events';
type Waiter<T> = {
  subscription: Disposable;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};
/** A cache fill survives cancellations without retaining detached callers. */
export class SharedRead<T> {
  readonly promise: Promise<T>;
  private waiters?: Set<Waiter<T>> = new Set();
  constructor(read: () => Promise<T>) {
    this.promise = Promise.resolve().then(read);
    void this.promise.then(value => this.settle(true, value), error => this.settle(false, error));
  }
  wait(signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const waiters = this.waiters;
    if (!signal || !waiters) return this.promise;
    return new Promise<T>((resolve, reject) => {
      const waiter: Waiter<T> = { resolve, reject, subscription: addAbortListener(signal, () => {
        waiters.delete(waiter);
        waiter.subscription[Symbol.dispose]();
        reject(signal.reason);
      }) };
      waiters.add(waiter);
    });
  }
  private settle(success: boolean, value: unknown): void {
    const waiters = this.waiters!;
    this.waiters = undefined;
    for (const waiter of waiters) {
      waiter.subscription[Symbol.dispose]();
      if (success) waiter.resolve(value as T);
      else waiter.reject(value);
    }
    waiters.clear();
  }
}
