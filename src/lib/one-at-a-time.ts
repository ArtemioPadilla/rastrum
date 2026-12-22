/**
 * Wraps `fn` so its calls run one after another: each starts once the
 * previous one has settled, whether it resolved or rejected.
 */
export function oneAtATime<T>(fn: () => Promise<T>): () => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return () => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => {});
    return run;
  };
}
