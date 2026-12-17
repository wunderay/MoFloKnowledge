import { afterAll, beforeAll, expect, it } from 'vitest';
import http from 'node:http';
import { once } from 'node:events';
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync } from 'node:zlib';
import { createPinnedFetcher } from '../../src/worker/network/pinned-transport';

const text = Buffer.from('<html><body>' + 'MoFloKnowledge fixture page. '.repeat(200) + '</body></html>');
let server: http.Server;
let fetcher: ReturnType<typeof createPinnedFetcher>;

beforeAll(async () => {
    server = http.createServer((req, res) => {
        const send = (headers: http.OutgoingHttpHeaders, body: Buffer) => { res.writeHead(200, headers).end(req.method === 'HEAD' ? undefined : body); };
        switch (req.url) {
            case '/upper': send({ 'content-encoding': 'GZIP' }, gzipSync(text)); return;
            case '/x-gzip': send({ 'content-encoding': ' x-gzip ' }, gzipSync(text)); return;
            case '/zlib': send({ 'content-encoding': 'deflate' }, deflateSync(text)); return;
            case '/raw': send({ 'content-encoding': 'Deflate' }, deflateRawSync(text)); return;
            case '/raw-split': {
                // The first byte alone, so the zlib-or-raw check has to wait for a second byte.
                const body = deflateRawSync(text);
                res.writeHead(200, { 'content-encoding': 'deflate' });
                res.write(body.subarray(0, 1));
                setTimeout(() => res.end(body.subarray(1)), 20);
                return;
            }
            case '/br': send({ 'content-encoding': 'BR' }, brotliCompressSync(text)); return;
            case '/head': res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': String(gzipSync(text).length) }).end(req.method === 'HEAD' ? undefined : gzipSync(text)); return;
            case '/empty': res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': '0' }).end(); return;
            case '/no-content': res.writeHead(204, { 'content-encoding': 'gzip' }).end(); return;
            case '/not-modified': res.writeHead(304, { 'content-encoding': 'deflate' }).end(); return;
            case '/compress': send({ 'content-encoding': 'compress' }, text); return;
            case '/bomb': send({ 'content-encoding': 'deflate' }, deflateRawSync(Buffer.alloc(4 * 1024 * 1024))); return;
            default: res.writeHead(404).end();
        }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    // Explicit controlled fixture-only injection, absent from all production entry points.
    fetcher = createPinnedFetcher(async (input) => { const url = new URL(input); url.port = String(port); return { url, addresses: [{ address: '127.0.0.1', family: 4 }] }; });
});

afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
});

it('decodes content codings case-insensitively and treats x-gzip as gzip', async () => {
    for (const path of ['/upper', '/x-gzip', '/br']) {
        const response = await fetcher(`http://example.com${path}`);
        expect(response.body.equals(text), path).toBe(true);
    }
});

it('inflates deflate replies whether zlib-wrapped or raw', async () => {
    for (const path of ['/zlib', '/raw', '/raw-split']) {
        const response = await fetcher(`http://example.com${path}`);
        expect(response.body.equals(text), path).toBe(true);
    }
});

it('returns an empty body for HEAD, 204, 304 and zero-length replies that name a coding', async () => {
    const head = await fetcher('http://example.com/head', { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.body.length).toBe(0);
    for (const [path, status] of [['/empty', 200], ['/no-content', 204], ['/not-modified', 304]] as const) {
        const response = await fetcher(`http://example.com${path}`);
        expect(response.status, path).toBe(status);
        expect(response.body.length, path).toBe(0);
    }
});

it('still refuses unknown codings and bounds decoded raw deflate', async () => {
    await expect(fetcher('http://example.com/compress')).rejects.toThrow('Unsupported response encoding');
    await expect(fetcher('http://example.com/bomb', { maxBytes: 64 * 1024 })).rejects.toThrow('budget');
    const truncated = await fetcher('http://example.com/bomb', { maxBytes: 1000, truncate: true });
    expect(truncated.body.length).toBe(1000);
});
