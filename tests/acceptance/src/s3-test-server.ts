import http from 'node:http';
import { createHash } from 'node:crypto';
import { URL } from 'node:url';

/**
 * Lightweight path-style S3-compatible HTTP server for local multi-account R2 acceptance tests.
 * Supports ListBuckets, HeadBucket, CreateBucket, PutObject (including presigned URLs),
 * HeadObject, GetObject (with HTTP Range 206), CopyObject, and DeleteObject.
 */
export class LocalS3Server {
  private server: http.Server | null = null;
  private readonly buckets = new Map<string, Map<string, Buffer>>();
  public getCountByKey = new Map<string, number>();

  async start(port = 0): Promise<string> {
    this.server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const parts = url.pathname.replace(/^\/+/, '').split('/');
        const bucket = decodeURIComponent(parts[0] ?? '');
        const key = decodeURIComponent(parts.slice(1).join('/'));

        if (!bucket && req.method === 'GET') {
          const xmlBuckets = Array.from(this.buckets.keys())
            .map((name) => `<Bucket><Name>${name}</Name><CreationDate>2026-01-01T00:00:00.000Z</CreationDate></Bucket>`)
            .join('');
          const xml = `<?xml version="1.0" encoding="UTF-8"?><ListAllMyBucketsResult><Owner><ID>owner</ID><DisplayName>owner</DisplayName></Owner><Buckets>${xmlBuckets}</Buckets></ListAllMyBucketsResult>`;
          res.writeHead(200, { 'Content-Type': 'application/xml' });
          res.end(xml);
          return;
        }

        if (bucket && !key) {
          if (req.method === 'PUT') {
            if (!this.buckets.has(bucket)) this.buckets.set(bucket, new Map());
            res.writeHead(200);
            res.end();
            return;
          }
          if (req.method === 'HEAD') {
            if (!this.buckets.has(bucket)) {
              res.writeHead(404);
              res.end();
              return;
            }
            res.writeHead(200);
            res.end();
            return;
          }
        }

        if (!this.buckets.has(bucket)) {
          this.buckets.set(bucket, new Map());
        }
        const store = this.buckets.get(bucket)!;

        if (req.method === 'PUT') {
          const copySource = req.headers['x-amz-copy-source'] as string | undefined;
          if (copySource) {
            const decoded = decodeURIComponent(copySource).replace(/^\/+/, '');
            const slash = decoded.indexOf('/');
            const srcBucket = decoded.slice(0, slash);
            const srcKey = decoded.slice(slash + 1);
            const data = this.buckets.get(srcBucket)?.get(srcKey);
            if (!data) {
              res.writeHead(404);
              res.end();
              return;
            }
            store.set(key, Buffer.from(data));
            const etag = createHash('md5').update(data).digest('hex');
            res.writeHead(200, { 'Content-Type': 'application/xml' });
            res.end(`<CopyObjectResult><ETag>"${etag}"</ETag></CopyObjectResult>`);
            return;
          }

          const chunks: Buffer[] = [];
          for await (const chunk of req) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const body = Buffer.concat(chunks);
          store.set(key, body);
          const etag = createHash('md5').update(body).digest('hex');
          res.writeHead(200, { ETag: `"${etag}"` });
          res.end();
          return;
        }

        if (req.method === 'HEAD') {
          const obj = store.get(key);
          if (!obj) {
            res.writeHead(404);
            res.end();
            return;
          }
          const etag = createHash('md5').update(obj).digest('hex');
          res.writeHead(200, {
            'Content-Length': String(obj.byteLength),
            ETag: `"${etag}"`,
          });
          res.end();
          return;
        }

        if (req.method === 'GET') {
          const obj = store.get(key);
          if (!obj) {
            res.writeHead(404);
            res.end();
            return;
          }
          this.getCountByKey.set(`${bucket}/${key}`, (this.getCountByKey.get(`${bucket}/${key}`) ?? 0) + 1);
          const rangeHeader = req.headers.range;
          if (rangeHeader && rangeHeader.startsWith('bytes=')) {
            const [s, e] = rangeHeader.replace('bytes=', '').split('-');
            const start = s ? Number(s) : 0;
            const end = e ? Math.min(Number(e), obj.byteLength - 1) : obj.byteLength - 1;
            const slice = obj.subarray(start, end + 1);
            res.writeHead(206, {
              'Content-Length': String(slice.byteLength),
              'Content-Range': `bytes ${start}-${end}/${obj.byteLength}`,
            });
            res.end(slice);
            return;
          }
          res.writeHead(200, { 'Content-Length': String(obj.byteLength) });
          res.end(obj);
          return;
        }

        if (req.method === 'DELETE') {
          store.delete(key);
          res.writeHead(204);
          res.end();
          return;
        }

        res.writeHead(405);
        res.end();
      } catch (err) {
        res.writeHead(500);
        res.end(String(err));
      }
    });

    await new Promise<void>((resolve) => this.server!.listen(port, '127.0.0.1', () => resolve()));
    const addr = this.server.address() as { port: number };
    return `http://127.0.0.1:${addr.port}`;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }
}
