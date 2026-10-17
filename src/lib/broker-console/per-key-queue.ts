// Runs async tasks one at a time per key, in call order. The console uses it
// per topic so a `broker_close_topic` can never land after a later
// `broker_open_topic` of the same topic (Ruling C18e). A failed task does not
// block the ones queued after it.
export interface PerKeyQueue {
  run<T>(key: string, task: () => Promise<T>): Promise<T>;
}

export function createPerKeyQueue(): PerKeyQueue {
  const tails = new Map<string, Promise<unknown>>();
  return {
    run<T>(key: string, task: () => Promise<T>): Promise<T> {
      const previous = tails.get(key) ?? Promise.resolve();
      const result = previous.then(task, task);
      const tail = result.catch(() => undefined);
      tails.set(key, tail);
      void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
      return result;
    },
  };
}
