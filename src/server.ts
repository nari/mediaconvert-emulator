import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { S3Client } from '@aws-sdk/client-s3';
import Fastify, { type FastifyError, type FastifyRequest } from 'fastify';
import type { Config } from './config.ts';
import { ApiError, badRequest, JobError, notFound } from './errors.ts';
import { createEmitter } from './events.ts';
import { JobManager } from './jobs.ts';
import { runFfprobe, toProbeResult } from './probe.ts';
import { download, parseS3Uri } from './s3.ts';

const BASE = '/2017-08-29';
const MAX_PROBE_FILES = 10;
const OPERATIONS: Record<string, string> = {
  [`POST ${BASE}/probe`]: 'Probe',
  [`POST ${BASE}/jobs`]: 'CreateJob',
  [`GET ${BASE}/jobs`]: 'ListJobs',
  [`GET ${BASE}/jobs/:id`]: 'GetJob',
  [`DELETE ${BASE}/jobs/:id`]: 'CancelJob',
  [`POST ${BASE}/endpoints`]: 'DescribeEndpoints',
};

export function buildServer(config: Config, s3: S3Client) {
  const app = Fastify({ logger: { level: config.logLevel }, bodyLimit: 1024 * 1024, genReqId: () => crypto.randomUUID() });
  const jsonParser = app.getDefaultJsonParser('error', 'error');
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    // body のない操作に application/json が付いた要求も受け付ける
    if (body === '') done(null, undefined);
    else jsonParser(req, body as string, done);
  });
  const jobs = new JobManager(config, s3, createEmitter(config, app.log), app.log);

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-amzn-requestid', req.id);
  });

  // 実機のエラー body。message 以外は Smithy モデルにないが、実機は返す
  const errorBody = (api: ApiError, req: FastifyRequest) => ({
    errorType: api.type,
    httpStatus: api.status,
    accountId: config.accountId,
    requestId: req.id,
    operation: OPERATIONS[`${req.method} ${req.routeOptions.url}`],
    message: api.message,
    settingsValidationErrorsJsonBlob: api.validation ? JSON.stringify(api.validation) : '',
  });

  // AWS SDK は X-Amzn-Errortype ヘッダと body.message からエラー型を復元する
  app.setErrorHandler((err: FastifyError | ApiError, req, reply) => {
    let api: ApiError;
    if (err instanceof ApiError) api = err;
    else if ((err as FastifyError).statusCode && (err as FastifyError).statusCode! < 500) api = badRequest(err.message);
    else {
      req.log.error({ err }, 'unhandled error');
      api = new ApiError('InternalServerErrorException', 500, 'Internal server error');
    }
    reply.status(api.status).header('x-amzn-errortype', api.type).send(errorBody(api, req));
  });
  app.setNotFoundHandler((req, reply) => {
    const api = notFound(`Unsupported operation: ${req.method} ${req.url}`);
    reply.status(api.status).header('x-amzn-errortype', api.type).send(errorBody(api, req));
  });

  // Docker HEALTHCHECK が頻繁に叩くためアクセスログを出さない
  app.get('/health', { logLevel: 'silent' }, async () => ({ status: 'ok' }));

  app.post(`${BASE}/probe`, async (req) => {
    const files = (req.body as { inputFiles?: unknown } | undefined)?.inputFiles;
    if (!Array.isArray(files) || files.length === 0) throw badRequest('You did not specify an input FileUrl, which is required. To resolve: Specify a FileUrl. Then resubmit your request.');
    if (files.length > MAX_PROBE_FILES) throw badRequest(`The emulator accepts up to ${MAX_PROBE_FILES} inputFiles per request`);
    const probeResults = [];
    for (const f of files) {
      const url = (f as { fileUrl?: unknown } | null)?.fileUrl;
      // HTTP(S) は実機では使えるので、エミュレータの制限だと分かるメッセージ（parseS3Uri のもの）を返す
      if (typeof url !== 'string' || !/^(s3|https?):\/\//.test(url)) throw badRequest('The specified fileUrl was invalid.');
      const { key } = parseS3Uri(url);
      if (!key) throw badRequest(`fileUrl must include an object key: ${String(url)}`);
      probeResults.push(await probeOne(url, config, s3));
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
    jobs.cancel((req.params as { id: string }).id);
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
      if (err instanceof JobError && err.code === 1404) throw notFound('The file does not exist.');
      if (err instanceof JobError) throw badRequest(err.message);
      throw err;
    }
    const ff = await runFfprobe(file, signal).catch(() => {
      throw badRequest('The provided input file type is not supported.');
    });
    return toProbeResult(ff, { eTag: head.ETag, fileSize: head.ContentLength, lastModified: head.LastModified, mimeType: head.ContentType });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
