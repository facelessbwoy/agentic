/**
 * Bounded-concurrency async generator combinator matching the blueprint's
 * `src/utils/generators.ts` `all(generators, concurrencyCap)` helper.
 *
 * Unlike `Promise.all()`, values are yielded incrementally as soon as any
 * active generator produces a value via `Promise.race`, and waiting generators
 * are pulled from the queue immediately as active slots finish.
 */

export async function* all<A>(
  generators: AsyncGenerator<A, void>[],
  concurrencyCap = Infinity,
): AsyncGenerator<A, void> {
  if (generators.length === 0) {
    return;
  }

  type RacedEntry = {
    readonly promise: Promise<RacedEntry>;
    readonly generator: AsyncGenerator<A, void>;
    readonly result: IteratorResult<A, void>;
  };

  const next = (generator: AsyncGenerator<A, void>): Promise<RacedEntry> => {
    const promise: Promise<RacedEntry> = generator.next().then((result) => ({
      promise,
      generator,
      result,
    }));
    return promise;
  };

  const cap = Number.isFinite(concurrencyCap)
    ? Math.max(1, Math.floor(concurrencyCap))
    : generators.length;

  const waiting = generators.slice(cap);
  const promises = new Set<Promise<RacedEntry>>(generators.slice(0, cap).map(next));

  while (promises.size > 0) {
    const { generator, promise, result } = await Promise.race(promises);
    promises.delete(promise);

    if (!result.done) {
      promises.add(next(generator));
      if (result.value !== undefined) {
        yield result.value;
      }
    } else if (waiting.length > 0) {
      const newGenerator = waiting.shift()!;
      promises.add(next(newGenerator));
    }
  }
}
