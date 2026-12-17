import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { Transform, type Readable, type TransformCallback } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate, createInflateRaw } from 'node:zlib';
import { crawlLimits } from '../../lib/config/crawl-limits';
import { approveDestination, type Address } from './destination-policy';
import { assertDocumentScope, normalizeUrl, NetworkPolicyError } from './url-scope';
const BOT_USER_AGENT = 'MoFloKnowledgeBot/1.0';
export interface FetchResult {
    requestedUrl: string;
    finalUrl: string;
    status: number;
    headers: Record<string, string>;
    body: Buffer;
    redirects: string[];
}
export interface FetchOptions {
    scope?: readonly string[];
    pathPrefix?: string;
    signal?: AbortSignal;
    maxBytes?: number;
    /** Keep the first `maxBytes` of a longer body instead of failing the request. */
    truncate?: boolean;
    timeoutMs?: number;
    method?: 'GET' | 'HEAD';
    redirect?: 'manual';
    onRequest?: (url: string) => Promise<void>;
}
export type DestinationApprover = (url: string) => Promise<{
    url: URL;
    addresses: Address[];
}>;
/**
 * "deflate" is meant to be zlib-wrapped (RFC 9110, section 8.4.1.2), but some servers send a raw deflate stream,
 * which browsers accept too. Reads the first two bytes, then inflates with the matching decoder.
 */
class DeflateDecoder extends Transform {
    private inner: Transform | undefined;
    private head = Buffer.alloc(0);
    override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
        if (this.inner) {
            this.inner.write(chunk, () => { callback(); });
            return;
        }
        this.head = Buffer.concat([this.head, chunk]);
        if (this.head.length < 2) {
            callback();
            return;
        }
        this.start().write(this.head, () => { callback(); });
    }
    override _flush(callback: TransformCallback) {
        let inner = this.inner;
        if (!inner) {
            if (!this.head.length) {
                callback();
                return;
            }
            inner = this.start();
            inner.write(this.head);
        }
        inner.once('end', () => { callback(); });
        inner.end();
    }
    override _destroy(error: Error | null, callback: (error?: Error | null) => void) {
        this.inner?.destroy();
        callback(error);
    }
    private start(): Transform {
        // A zlib header: compression method 8 in the low nibble, and the first two bytes a multiple of 31.
        const zlib = this.head.length >= 2 && (this.head[0] & 0x0f) === 8 && this.head.readUInt16BE(0) % 31 === 0;
        const inner = zlib ? createInflate() : createInflateRaw();
        inner.on('data', (data: Buffer) => { this.push(data); });
        inner.on('error', (error) => { this.destroy(error); });
        this.inner = inner;
        return inner;
    }
}
/** Content codings are case-insensitive (RFC 9110, section 8.4.1) and x-gzip means gzip; undefined = not encoded, null = unsupported. */
function contentDecoder(header: string | undefined): Transform | null | undefined {
    const coding = header?.trim().toLowerCase();
    if (!coding || coding === 'identity') {
      return undefined;
    }
    if (coding === 'gzip' || coding === 'x-gzip') {
      return createGunzip();
    }
    if (coding === 'deflate') {
      return new DeflateDecoder();
    }
    return coding === 'br' ? createBrotliDecompress() : null;
}
// Dependency injection is module-local construction, never environment-controlled private-IP allowances.
export function createPinnedFetcher(approve: DestinationApprover) {
    return async function fetchPinned(input: string, options: FetchOptions = {}): Promise<FetchResult> {
        const requestedUrl = normalizeUrl(input);
        let current = requestedUrl;
        const redirects: string[] = [];
        const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(options.timeoutMs ?? crawlLimits().fetchMs)]);
        const maxBytes = Math.min(options.maxBytes ?? crawlLimits().maxHtmlBytes, Math.max(crawlLimits().maxHtmlBytes, crawlLimits().maxDesignBytes));
        for (;;) {
            if (options.scope) {
              assertDocumentScope(current, options.scope, options.pathPrefix);
            }
            signal.throwIfAborted();
            await options.onRequest?.(current);
            signal.throwIfAborted();
            const { url, addresses } = await new Promise<Awaited<ReturnType<DestinationApprover>>>((resolve, reject) => { const abort = () => { reject(signal.reason); }; signal.addEventListener('abort', abort, { once: true }); approve(current).then(resolve, reject).finally(() => { signal.removeEventListener('abort', abort); }); if (signal.aborted) {
              abort();
            } });
            signal.throwIfAborted();
            const selected = addresses[0];
            const result = await new Promise<FetchResult>((resolve, reject) => {
                const request = (url.protocol === 'https:' ? https : http).request({
                    protocol: url.protocol, hostname: selected.address, family: selected.family, port: url.port || (url.protocol === 'https:' ? 443 : 80), path: url.pathname + url.search,
                    method: options.method ?? 'GET', agent: false, signal,
                    headers: { host: url.host, 'user-agent': BOT_USER_AGENT, 'accept-encoding': 'gzip, deflate, br', accept: 'text/html, text/plain;q=0.9, */*;q=0.1' },
                    ...(url.protocol === 'https:' ? { servername: url.hostname, rejectUnauthorized: true, checkServerIdentity: (_host: string, cert: tls.PeerCertificate) => tls.checkServerIdentity(url.hostname, cert) } : {}),
                }, response => {
                    const headers: Record<string, string> = {};
                    for (const [key, value] of Object.entries(response.headers)) {
                      if (value !== undefined) {
                        headers[key] = Array.isArray(value) ? value.join(', ') : value;
                      }
                    }
                    const status = response.statusCode ?? 0;
                    if ([301, 302, 303, 307, 308].includes(status)) {
                        response.destroy();
                        resolve({ requestedUrl, finalUrl: current, status, headers, body: Buffer.alloc(0), redirects: [...redirects] });
                        return;
                    }
                    let decoded: Readable = response;
                    // HEAD, 204 and 304 replies carry no content even when they name a coding (RFC 9110, sections 9.3.2 and 15.3.5);
                    // a decoder fed nothing fails, so only a reply that can have a body is decoded.
                    const bodiless = options.method === 'HEAD' || status === 204 || status === 304 || response.headers['content-length'] === '0';
                    const decoder = bodiless ? undefined : contentDecoder(response.headers['content-encoding']);
                    if (decoder !== undefined) {
                        if (!decoder) {
                            response.destroy();
                            reject(new NetworkPolicyError('Unsupported response encoding'));
                            return;
                        }
                        response.on('error', error => decoder.destroy(error));
                        decoded = response.pipe(decoder);
                    }
                    const chunks: Buffer[] = [];
                    let bytes = 0;
                    let done = false;
                    decoded.on('data', (chunk: Buffer) => { if (done) {
                        return;
                    } bytes += chunk.length; if (bytes > maxBytes && options.truncate) {
                        done = true;
                        chunks.push(chunk.subarray(0, chunk.length - (bytes - maxBytes)));
                        resolve({ requestedUrl, finalUrl: current, status: response.statusCode ?? 0, headers, body: Buffer.concat(chunks), redirects: [...redirects] });
                        decoded.destroy();
                        request.destroy();
                    }
                    else if (bytes > maxBytes) {
                        const error = new NetworkPolicyError('Decoded response byte budget exceeded');
                        decoded.destroy(error);
                        request.destroy(error);
                    }
                    else {
                      chunks.push(chunk);
                    } });
                    decoded.on('error', reject);
                    decoded.on('end', () => { resolve({ requestedUrl, finalUrl: current, status: response.statusCode ?? 0, headers, body: Buffer.concat(chunks), redirects: [...redirects] }); });
                });
                request.on('error', reject);
                request.end();
            });
            if (![301, 302, 303, 307, 308].includes(result.status) || options.redirect === 'manual') {
              return result;
            }
            if (!result.headers.location || redirects.length >= 5) {
              throw new NetworkPolicyError('Missing redirect target or redirect limit exceeded');
            }
            const next = normalizeUrl(result.headers.location, current);
            if (options.scope) {
              assertDocumentScope(next, options.scope, options.pathPrefix);
            }
            redirects.push(next);
            current = next;
        }
    };
}
export const fetchDocument = createPinnedFetcher(approveDestination);
