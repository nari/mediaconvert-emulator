import fs from 'node:fs/promises';
import path from 'node:path';
import type { S3Client } from '@aws-sdk/client-s3';
import Fastify, { type FastifyError } from 'fastify';
import type { Config } from './config.ts';
import { ApiError, badRequest, JobError, notFound, unprocessable } from './errors.ts';
import { createEmitter } from './events.ts';
import { JobManager } from './jobs.ts';
import { runFfprobe, toProbeResult } from './probe.ts';
import { download, parseS3Uri } from './s3.ts';

const BASE = '/2017-08-29';
const MAX_PROBE_FILES = 10;

export function buildServer(config: Config, s3: S3Client) {
  const app = Fastify({ logger: { level: config.logLevel }, bodyLimit: 1024 * 1024 });
  const jobs = new JobManager(config, s3, createEmitter(config, app.log), app.log);

  // AWS SDK は X-Amzn-Errortype ヘッダと body.message からエラー型を復元する
  app.setErrorHandler((err: FastifyError | ApiError, req, reply) => {
    let api: ApiError;
    if (err instanceof ApiError) api = err;
    else if ((err as FastifyError).statusCode && (err as FastifyError).statusCode! < 500) api = badRequest(err.message);
    else {
      req.log.error({ err }, 'unhandled error');
      api = new ApiError('InternalServerErrorException', 500, 'Internal server error');
    }
    reply.status(api.status).header('x-amzn-errortype', api.type).send({ message: api.message });
  });
  app.setNotFoundHandler((req, reply) => {
    reply.status(404).header('x-amzn-errortype', 'NotFoundException').send({ message: `Unsupported operation: ${req.method} ${req.url}` });
  });

  // Docker HEALTHCHECK が頻繁に叩くためアクセスログを出さない
  app.get('/health', { logLevel: 'silent' }, async () => ({ status: 'ok' }));

  app.post(`${BASE}/probe`, async (req) => {
    const files = (req.body as { inputFiles?: unknown } | undefined)?.inputFiles;
    if (!Array.isArray(files) || files.length === 0) throw badRequest('inputFiles must contain at least one file');
    if (files.length > MAX_PROBE_FILES) throw badRequest(`The emulator accepts up to ${MAX_PROBE_FILES} inputFiles per request`);
    const probeResults = [];
    for (const f of files) {
      const url = (f as { fileUrl?: unknown } | null)?.fileUrl;
      const { key } = parseS3Uri(url);
      if (!key) throw badRequest(`fileUrl must include an object key: ${String(url)}`);
      probeResults.push(await probeOne(url as string, config, s3));
    }
    return { probeResults };
  });

  app.post(`${BASE}/jobs`, async (req, reply) => {
    const job = jobs.create(req.body);
    reply.status(201);
    return { job };
  });

  app.get(`${BASE}/jobs/:id`, async (req) => ({ job: jobs.get((req.params as { id: string }).id) }));

  app.get(`${BASE}/jobs`, async (req) => jobs.list(req.query as Record<string, string>));

  app.delete(`${BASE}/jobs/:id`, async (req, reply) => {
    await jobs.cancel((req.params as { id: string }).id);
    reply.status(202);
    return {};
  });

  // DescribeEndpoints（deprecated）: 自分自身の URL を返す
  app.post(`${BASE}/endpoints`, async (req) => ({ endpoints: [{ url: `${req.protocol}://${req.host}` }] }));

  return { app, jobs };
}

// S3 から一時ファイルへ落として ffprobe する
async function probeOne(url: string, config: Config, s3: S3Client) {
  const signal = AbortSignal.timeout(config.jobTimeoutSeconds * 1000);
  const dir = await fs.mkdtemp(path.join(config.workDir, 'probe-'));
  try {
    const file = path.join(dir, 'input');
    let head;
    try {
      head = await download(s3, url, file, config.maxInputFileSizeBytes, signal);
    } catch (err) {
      if (signal.aborted) throw badRequest(`Timed out downloading [${url}]`);
      if (err instanceof JobError && err.code === 1404) throw notFound(err.message);
      if (err instanceof JobError) throw badRequest(err.message);
      throw err;
    }
    const ff = await runFfprobe(file, signal).catch(() => {
      throw unprocessable(`Unable to probe [${url}]: the file is not a recognized media file`);
    });
    return toProbeResult(ff, { eTag: head.ETag, fileSize: head.ContentLength, lastModified: head.LastModified, mimeType: head.ContentType });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
