import { afterAll, beforeAll, expect, it } from 'vitest';
import http from 'node:http';
import { once } from 'node:events';
import type { Address } from '../../src/worker/network/destination-policy';
import { createPinnedFetcher } from '../../src/worker/network/pinned-transport';

// The fixture listens on 127.0.0.1 only, so 127.0.0.2 on the same port refuses the connection.
const REFUSED: Address = { address: '127.0.0.2', family: 4 };
const LIVE: Address = { address: '127.0.0.1', family: 4 };
let server: http.Server;
let port = 0;
let hits = 0;

beforeAll(async () => {
    server = http.createServer((req, res) => {
        hits++;
        if (req.url === '/reset') {
            req.socket.destroy();
            return;
        }
        res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    port = (server.address() as { port: number }).port;
});

afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
});

// Explicit controlled fixture-only injection, absent from all production entry points.
const fetcherFor = (addresses: Address[]) => {
    let approvals = 0;
    const fetcher = createPinnedFetcher(async (input) => { approvals++; const url = new URL(input); url.port = String(port); return { url, addresses }; });
    return { fetcher, approvals: () => approvals };
};

it('tries the next approved address when the first refuses the connection', async () => {
    const { fetcher, approvals } = fetcherFor([REFUSED, LIVE]);
    const response = await fetcher('http://example.com/');
    expect(response.status).toBe(200);
    expect(response.body.toString()).toBe('ok');
    expect(approvals()).toBe(1);
});

it('fails with the connection error when every approved address refuses', async () => {
    const { fetcher } = fetcherFor([REFUSED, REFUSED]);
    await expect(fetcher('http://example.com/')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
});

it('tries at most four addresses', async () => {
    const { fetcher } = fetcherFor([REFUSED, REFUSED, REFUSED, REFUSED, LIVE]);
    await expect(fetcher('http://example.com/')).rejects.toMatchObject({ code: 'ECONNREFUSED' });
});

it('does not resend a request after the server accepted the connection', async () => {
    const { fetcher } = fetcherFor([LIVE, LIVE]);
    const before = hits;
    await expect(fetcher('http://example.com/reset')).rejects.toThrow();
    expect(hits - before).toBe(1);
});
