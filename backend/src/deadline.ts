/**
 * A signal that aborts after `ms` unless `end` is called first. The timer of
 * `AbortSignal.timeout` outlives the work it guards, and a pending timer keeps
 * an idle Durable Object in memory, which Cloudflare bills as running.
 */
export function startDeadline(ms: number) {
  const controller = new AbortController();
  const timer = setTimeout(
    () =>
      controller.abort(
        new DOMException(`Timed out after ${ms} ms`, "TimeoutError"),
      ),
    ms,
  );
  return { signal: controller.signal, end: () => clearTimeout(timer) };
}

/** Runs `work` under a deadline that ends with it. */
export async function withDeadline<T>(
  ms: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const { signal, end } = startDeadline(ms);
  try {
    return await work(signal);
  } finally {
    end();
  }
}
