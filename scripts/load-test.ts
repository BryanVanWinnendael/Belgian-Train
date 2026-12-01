/**
 * WebSocket load smoke test. Opens N clients, waits for the first snapshot on each,
 * then reports message throughput for a few seconds.
 *
 *   npm run load-test -- --clients 50 --seconds 10
 *   npm run load-test -- --url ws://127.0.0.1:3001/ws --clients 200
 */
interface Options {
  clients: number;
  seconds: number;
  url: string;
}

function parseArgs(argv: string[]): Options {
  const options: Options = { clients: 20, seconds: 10, url: 'ws://127.0.0.1:3001/ws' };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const value = (): string => {
      const next = argv[i + 1];
      if (!next) throw new Error(`${arg} needs a value`);
      i += 1;
      return next;
    };
    if (arg === '--clients') options.clients = Number(value());
    else if (arg === '--seconds') options.seconds = Number(value());
    else if (arg === '--url') options.url = value();
    else if (arg === '--help' || arg === '-h') {
      console.log('usage: load-test [--clients 20] [--seconds 10] [--url ws://127.0.0.1:3001/ws]');
      process.exit(0);
    } else if (!arg.startsWith('-')) {
      positional.push(arg);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  // npm on Windows drops `--flag` tokens when forwarding; also accept `-- 50 8`.
  if (positional[0]) options.clients = Number(positional[0]);
  if (positional[1]) options.seconds = Number(positional[1]);
  if (positional[2]) options.url = positional[2];
  return options;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const latencies: number[] = [];
  let messages = 0;
  let bytes = 0;
  let trains = 0;
  const sockets: WebSocket[] = [];
  const started = performance.now();

  await Promise.all(
    Array.from({ length: options.clients }, (_, index) => {
      return new Promise<void>((resolve, reject) => {
        const socket = new WebSocket(options.url);
        sockets.push(socket);
        const opened = performance.now();
        let first = true;
        const timeout = setTimeout(() => reject(new Error(`client ${index} timed out`)), 15_000);
        socket.onerror = () => {
          clearTimeout(timeout);
          reject(new Error(`client ${index} could not connect to ${options.url}`));
        };
        socket.onmessage = (event) => {
          const text = typeof event.data === 'string' ? event.data : '';
          messages += 1;
          bytes += text.length;
          if (first) {
            first = false;
            latencies.push(performance.now() - opened);
            const message = JSON.parse(text) as { type?: string; trains?: unknown[] };
            if (message.type === 'snapshot') trains = Math.max(trains, message.trains?.length ?? 0);
            clearTimeout(timeout);
            resolve();
          }
        };
      });
    }),
  );

  const connectedMs = performance.now() - started;
  await sleep(options.seconds * 1000);
  for (const socket of sockets) socket.close();

  const seconds = (performance.now() - started) / 1000;
  console.log(`clients:        ${options.clients}`);
  console.log(`trains:         ${trains}`);
  console.log(`snapshot p50:   ${percentile(latencies, 50).toFixed(1)} ms`);
  console.log(`snapshot p95:   ${percentile(latencies, 95).toFixed(1)} ms`);
  console.log(`connect all:    ${connectedMs.toFixed(0)} ms`);
  console.log(`messages:       ${messages} in ${seconds.toFixed(1)} s (${(messages / seconds).toFixed(0)}/s)`);
  console.log(`payload:        ${(bytes / 1024).toFixed(1)} KiB (${(bytes / 1024 / options.clients).toFixed(1)} KiB/client)`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
