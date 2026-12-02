// One request queue per dyno keeps parallel report runs below Notion's rate limit.
export function createNotionFetch(
  fetchImpl: typeof fetch = fetch,
  { gapMs = 350, timeoutMs = 15000, retryDelayMs = 500, attempts = 3 } = {},
): typeof fetch {
  let queue: Promise<void> = Promise.resolve();
  let nextStart = 0;
  const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  return (async (input: any, init: any = {}) => {
    const method = (init.method || "GET").toUpperCase();
    const canRetry = method === "GET" || String(input).split("?")[0].endsWith("/query");
    for (let attempt = 0; ; attempt++) {
      const slot = queue.then(async () => {
        await wait(Math.max(0, nextStart - Date.now()));
        nextStart = Date.now() + gapMs;
      });
      queue = slot.catch(() => {});
      await slot;
      const controller = new AbortController();
      const abort = () => controller.abort();
      if (init.signal?.aborted) abort();
      init.signal?.addEventListener("abort", abort, { once: true });
      const timer = setTimeout(abort, timeoutMs);
      let response: Response;
      try {
        const raw = await fetchImpl(input, { ...init, signal: controller.signal });
        // Keep the timeout active until the response body has finished too.
        const bytes = await raw.arrayBuffer();
        response = new Response([204, 205, 304].includes(raw.status) ? null : bytes, {
          status: raw.status, statusText: raw.statusText, headers: raw.headers,
        });
      } catch (err) {
        if (!canRetry || init.signal?.aborted || attempt + 1 >= attempts) throw err;
        await wait(retryDelayMs * 2 ** attempt);
        continue;
      } finally {
        clearTimeout(timer);
        init.signal?.removeEventListener("abort", abort);
      }
      if (!canRetry || ![429, 500, 502, 503, 504].includes(response.status) || attempt + 1 >= attempts) return response;
      const retryAfter = Number(response.headers.get("retry-after") || 0) * 1000;
      await wait(Math.min(15000, Math.max(retryAfter, retryDelayMs * 2 ** attempt)));
    }
  }) as typeof fetch;
}
