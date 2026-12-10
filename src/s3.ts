import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client, type HeadObjectCommandOutput } from '@aws-sdk/client-s3';
import { LOCAL_CREDENTIALS, type Config } from './config.ts';
import { badRequest, ErrorCode, JobError } from './errors.ts';

export type S3Location = { bucket: string; key: string };

// s3://bucket/key を分解する。key は空（バケット直下の destination）を許す
export function parseS3Uri(uri: unknown): S3Location {
  if (typeof uri !== 'string') throw badRequest('S3 URI must be a string');
  const m = /^s3:\/\/([a-z0-9][a-z0-9.\-]{1,61}[a-z0-9])(?:\/(.*))?$/.exec(uri);
  if (!m) throw badRequest(`Invalid S3 URI: ${uri}. Only s3://bucket/key URIs are supported by the emulator`);
  return { bucket: m[1], key: m[2] ?? '' };
}

export const createS3 = (config: Config) =>
  new S3Client({ region: config.region, endpoint: config.s3Endpoint, credentials: LOCAL_CREDENTIALS, forcePathStyle: true });

// S3 SDK の例外を MediaConvert のジョブエラーコードに変換する
export function toJobError(err: unknown, uri: string, write = false): JobError {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  const status = e.$metadata?.httpStatusCode;
  // 実機の文面に合わせる（docs/design.md 6.2）
  const unreadable = (why: string) => `Unable to open input file [${uri}]: [Failed probe/open: [Can't read input stream: [Failed to read data: ${why}]]]`;
  if (e.name === 'NoSuchKey' || e.name === 'NotFound' || e.name === 'NoSuchBucket' || status === 404) {
    return new JobError(ErrorCode.FILE_NOT_FOUND, write ? `File not found: [${uri}]` : unreadable('HeadObject failed'));
  }
  if (e.name === 'AccessDenied' || status === 403) return new JobError(ErrorCode.S3_ACCESS_DENIED, write ? `Access denied: [${uri}]` : unreadable(`Access denied to [${uri}]`));
  if (write) return new JobError(ErrorCode.S3_WRITE, `Failed to write [${uri}]: ${String(err)}`);
  return new JobError(ErrorCode.FILE_ACCESS, `Unable to open input file [${uri}]: ${String(err)}`);
}

// サイズ上限を確認してから一時ファイルへダウンロードする
export async function download(
  s3: S3Client,
  uri: string,
  dest: string,
  maxBytes: number,
  abortSignal?: AbortSignal,
): Promise<HeadObjectCommandOutput> {
  const { bucket, key } = parseS3Uri(uri);
  abortSignal?.throwIfAborted();
  try {
    const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }), { abortSignal });
    if ((head.ContentLength ?? 0) > maxBytes) {
      throw new JobError(ErrorCode.FILE_ACCESS, `Input file [${uri}] is ${head.ContentLength} bytes, larger than MAX_INPUT_FILE_SIZE_BYTES (${maxBytes})`);
    }
    const obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }), { abortSignal });
    // HeadObject 後の差し替えや ContentLength 欠落に備え、実際の受信量でも上限を守る
    let received = 0;
    const limit = async function* (src: AsyncIterable<Buffer>) {
      for await (const chunk of src) {
        received += chunk.length;
        if (received > maxBytes) throw new JobError(ErrorCode.FILE_ACCESS, `Input file [${uri}] is larger than MAX_INPUT_FILE_SIZE_BYTES (${maxBytes})`);
        yield chunk;
      }
    };
    await pipeline(obj.Body as Readable, limit, fs.createWriteStream(dest), { signal: abortSignal });
    return head;
  } catch (err) {
    if (err instanceof JobError || abortSignal?.aborted) throw err;
    throw toJobError(err, uri);
  }
}

// shortcut: 単発 PutObject なので 5GB が上限。超える出力が必要になったら @aws-sdk/lib-storage の multipart に切り替える
export async function upload(s3: S3Client, file: string, loc: S3Location, contentType: string, abortSignal?: AbortSignal) {
  abortSignal?.throwIfAborted();
  const { size } = await fs.promises.stat(file);
  try {
    await s3.send(
      new PutObjectCommand({ Bucket: loc.bucket, Key: loc.key, Body: fs.createReadStream(file), ContentLength: size, ContentType: contentType }),
      { abortSignal },
    );
  } catch (err) {
    if (abortSignal?.aborted) throw err;
    throw toJobError(err, `s3://${loc.bucket}/${loc.key}`, true);
  }
}
