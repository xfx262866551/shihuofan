import { once } from 'node:events';
import type { Server } from 'node:http';

// Node's fetch (undici) refuses the WHATWG bad-port list with
// "TypeError: fetch failed — Caused by: Error: bad port", even for loopback fixtures.
// Windows hands out listen(0) ports from its dynamic range (1024–15000 on this host),
// which overlaps blocked ports such as 6665–6669, 6679, 6697, 10080, 6000 and 6566.
// Keep listening until the OS assigns a port that fetch can actually reach.
const BAD_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
  101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161,
  179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563,
  587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060,
  5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export async function listenLoopback(server: Server): Promise<number> {
  for (;;) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing server address');
    if (!BAD_PORTS.has(address.port)) return address.port;
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}
