// Opt in so the worker and bot can be deployed independently. Fast jobs keep their normal HTTP response.
export const progressHeader = 'x-media-progress';
const intervalMs = 4 * 60_000;

async function waitForResult(job: Promise<Response>, interval: number) {
  const tick = Promise.withResolvers<null>();
  const timer = setTimeout(() => tick.resolve(null), interval);
  try { return await Promise.race([ job, tick.promise ]); } finally { clearTimeout(timer); }
}

export async function keepWorkerAlive(job: Promise<Response>, interval = intervalMs) {
  const ready = await waitForResult(job, interval);
  if (ready) return ready;

  // Send a space at each interval, then a single JSON line with the original status and headers.
  // The rest of the stream is the unmodified payload, including any binary video or image bytes.
  const pulse = new Uint8Array([ 32 ]);
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(pulse); },
    async pull(controller) {
      const response = await waitForResult(job, interval);
      if (!response) {
        controller.enqueue(pulse);
        return;
      }
      const metadata = { status: response.status, headers: Array.from(response.headers) };
      controller.enqueue(Buffer.from(JSON.stringify(metadata) + '\n'));
      if (response.body) for await (const chunk of response.body) controller.enqueue(chunk);
      controller.close();
    },
  });
  return new Response(body, { headers: { [progressHeader]: '1', 'cache-control': 'no-store, no-transform' } });
}

export async function workerResult(response: Response) {
  if (!response.ok || response.headers.get(progressHeader) !== '1' || !response.body) return response;
  const reader = response.body.getReader();
  let line = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error('Missing media result');
      const end = value.indexOf(10);
      const prefix = end < 0 ? value : value.subarray(0, end);
      if (line.length + prefix.length > 4096) throw new Error('Invalid media result');
      line += Buffer.from(prefix).toString('ascii');
      if (end < 0) continue;
      const { status, headers } = JSON.parse(line);
      if (!Number.isInteger(status) || !Array.isArray(headers)) throw new Error('Invalid media response');
      const rest = value.subarray(end + 1);
      const body = new ReadableStream<Uint8Array>({
        start(controller) { if (rest.length) controller.enqueue(rest); },
        async pull(controller) {
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
        cancel(reason) { return reader.cancel(reason); },
      });
      return new Response(body, { status, headers });
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
}
