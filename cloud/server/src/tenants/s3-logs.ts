import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import type { LogReader } from './status-service.js';
import type { StateReader } from './stats-service.js';

/**
 * A range of a job's log object: its last `bytes`, or the `bytes` before byte `end`
 * (tenants/status-service.ts). The API's role
 * may read `tenants/*\/results/*` and nothing else, not even list the bucket, so S3 answers a
 * missing object with 403 AccessDenied rather than 404 NoSuchKey: from here the two cannot be
 * told apart. Both are reported as `missing`; the service decides from the job's age whether
 * that means expired (410) or not readable (an error to look into).
 */
export function createS3LogReader(s3: Pick<S3Client, 'send'>, bucket: string): LogReader {
  return async (key, { bytes: count, end }) => {
    const range = end === undefined ? `bytes=-${count}` : `bytes=${Math.max(0, end - count)}-${end - 1}`;
    try {
      const out = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: range }));
      const bytes = (await out.Body?.transformToByteArray()) ?? new Uint8Array();
      const m = /bytes (\d+)-\d+\/(\d+)$/.exec(out.ContentRange ?? '');
      return m ? { bytes, start: Number(m[1]), size: Number(m[2]) } : { bytes, start: 0, size: out.ContentLength ?? bytes.length };
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name === 'NoSuchKey' || name === 'AccessDenied') return null;
      // An empty object cannot satisfy a range (nor can a start past the object's end).
      if (name === 'InvalidRange') return { bytes: new Uint8Array(), start: 0, size: 0 };
      throw err;
    }
  };
}

/**
 * A tenant's shared state database, read only when it changed (`If-None-Match`). As for logs, the
 * role cannot list the bucket, so a state object that does not exist yet answers 403: no state.
 */
export function createS3StateReader(s3: Pick<S3Client, 'send'>, bucket: string): StateReader {
  return async (key, etag) => {
    try {
      const out = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key, ...(etag ? { IfNoneMatch: etag } : {}) }));
      const body = (await out.Body?.transformToByteArray()) ?? new Uint8Array();
      return { body, etag: out.ETag ?? '', ...(out.LastModified ? { lastModified: out.LastModified.toISOString() } : {}) };
    } catch (err) {
      const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (e.name === 'NotModified' || e.$metadata?.httpStatusCode === 304) return { unchanged: true };
      if (e.name === 'NoSuchKey' || e.name === 'AccessDenied') return null;
      throw err;
    }
  };
}
