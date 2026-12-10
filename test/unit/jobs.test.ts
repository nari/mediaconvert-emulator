import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { S3Client } from '@aws-sdk/client-s3';
import type { FastifyBaseLogger } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.ts';
import { buildDetail } from '../../src/events.ts';
import { JobManager, transition, type Job } from '../../src/jobs.ts';

const body = (token?: string) => ({
  role: 'arn:aws:iam::000000000000:role/r',
  clientRequestToken: token,
  userMetadata: { k: 'v' },
  settings: {
    inputs: [{ fileInput: 's3://in-bucket/a.mp4' }],
    outputGroups: [{
      outputGroupSettings: { type: 'FILE_GROUP_SETTINGS', fileGroupSettings: { destination: 's3://out-bucket/' } },
      outputs: [{ videoDescription: { codecSettings: { codec: 'H_264', h264Settings: { rateControlMode: 'CBR', bitrate: 1000000 } } } }],
    }],
  },
});

const silent = { child: () => silent, info() {}, warn() {}, error() {} } as unknown as FastifyBaseLogger;

// S3 呼び出しが abort されるまで返らないスタブ（ジョブを PROGRESSING のまま止める）
const hangingS3 = {
  send: (_cmd: unknown, opts?: { abortSignal?: AbortSignal }) =>
    new Promise((_, reject) => opts?.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')))),
} as unknown as S3Client;

const waitFor = async (cond: () => boolean) => {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(cond()).toBe(true);
};

describe('transition', () => {
  const job = (status: Job['status']) => ({ status }) as Job;
  it('許可された遷移のみ受け付ける', () => {
    const j = job('SUBMITTED');
    transition(j, 'PROGRESSING');
    transition(j, 'COMPLETE');
    expect(j.status).toBe('COMPLETE');
    expect(() => transition(job('COMPLETE'), 'PROGRESSING')).toThrow('invalid job transition');
    expect(() => transition(job('CANCELED'), 'ERROR')).toThrow();
    expect(() => transition(job('SUBMITTED'), 'COMPLETE')).toThrow();
  });
});

describe('JobManager', () => {
  let tmp: string;
  let jobs: JobManager;
  let events: Job[];

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mce-test-'));
    const config = loadConfig({ WORK_DIR: tmp, AWS_ENDPOINT_URL: 'http://localhost:4566', MAX_CONCURRENT_JOBS: '1' });
    await fs.mkdir(config.workDir, { recursive: true });
    events = [];
    jobs = new JobManager(config, hangingS3, async (j) => { events.push(structuredClone(j)); }, silent);
  });
  afterEach(async () => {
    await jobs.shutdown();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('SUBMITTED で返し、同時実行数を超えたジョブは待機させる', async () => {
    const a = jobs.create(body());
    const b = jobs.create(body());
    expect(a.status).toBe('SUBMITTED');
    expect(a).toMatchObject({ priority: 0, statusUpdateInterval: 'SECONDS_60', accelerationSettings: { mode: 'DISABLED' } });
    expect(jobs.create({ ...body(), priority: 5 }).priority).toBe(5);
    expect(jobs.create({ ...body(), priority: null }).priority).toBe(0);
    expect(a.arn).toBe(`arn:aws:mediaconvert:us-east-1:000000000000:jobs/${a.id}`);
    expect(jobs.get(a.id).status).toBe('PROGRESSING');
    expect(jobs.get(b.id).status).toBe('SUBMITTED');
    await waitFor(() => events.length === 1);
    expect(events.map((e) => e.status)).toEqual(['PROGRESSING']);
  });

  it('clientRequestToken が同じなら同じジョブを返す', () => {
    const a = jobs.create(body('tok-1'));
    expect(jobs.create(body('tok-1')).id).toBe(a.id);
    expect(jobs.create(body('tok-2')).id).not.toBe(a.id);
  });

  it('待機中ジョブは priority の高い順、同値なら投入順に開始する', async () => {
    const running = jobs.create(body());
    const low = jobs.create({ ...body(), priority: -1 });
    const high1 = jobs.create({ ...body(), priority: 10 });
    const high2 = jobs.create({ ...body(), priority: 10 });
    jobs.cancel(running.id);
    await waitFor(() => jobs.get(high1.id).status === 'PROGRESSING');
    expect(jobs.get(low.id).status).toBe('SUBMITTED');
    expect(jobs.get(high2.id).status).toBe('SUBMITTED');
    jobs.cancel(high1.id);
    await waitFor(() => jobs.get(high2.id).status === 'PROGRESSING');
  });

  it('待機中・実行中のジョブをキャンセルでき、終了済みには何もしない', async () => {
    const a = jobs.create(body());
    const b = jobs.create(body());
    await waitFor(() => events.length === 1);
    jobs.cancel(b.id);
    expect(jobs.get(b.id).status).toBe('CANCELED');
    jobs.cancel(a.id);
    await waitFor(() => jobs.get(a.id).status === 'CANCELED');
    expect(events.map((e) => `${e.id === a.id ? 'a' : 'b'}:${e.status}`)).toEqual(['a:PROGRESSING', 'a:CANCELED']);
    jobs.cancel(a.id);
    expect(jobs.get(a.id).status).toBe('CANCELED');
    expect(jobs.get(a.id)).not.toHaveProperty('jobPercentComplete');
    expect(() => jobs.cancel('1700000000000-abcdef')).toThrow(expect.objectContaining({ type: 'NotFoundException' }));
    expect(() => jobs.cancel('nope')).toThrow(expect.objectContaining({ type: 'BadRequestException' }));
  });

  it('タイムアウトで ERROR(1522) になる', async () => {
    const config = loadConfig({ WORK_DIR: tmp, AWS_ENDPOINT_URL: 'http://localhost:4566', JOB_TIMEOUT_SECONDS: '1' });
    const m = new JobManager(config, hangingS3, async () => {}, silent);
    const { id } = m.create(body());
    await new Promise((r) => setTimeout(r, 1500));
    expect(m.get(id)).toMatchObject({ status: 'ERROR', errorCode: 1522 });
  }, 5000);

  it('shutdown で待機中・実行中のジョブを ERROR にする', async () => {
    const a = jobs.create(body());
    const b = jobs.create(body());
    await jobs.shutdown();
    expect(jobs.get(a.id)).toMatchObject({ status: 'ERROR', errorCode: 1999 });
    expect(jobs.get(b.id)).toMatchObject({ status: 'ERROR', errorCode: 1999 });
  });

  it('ListJobs は新しい順・ページング・status 絞り込みに対応する', async () => {
    const ids = [jobs.create(body()).id, jobs.create(body()).id, jobs.create(body()).id];
    expect(jobs.get(ids[0]).status).toBe('PROGRESSING'); // MAX_CONCURRENT_JOBS=1 なので先頭だけ実行中
    const p1 = jobs.list({ maxResults: '2' });
    expect(p1.jobs.map((j) => j.id)).toEqual([ids[2], ids[1]]);
    const p2 = jobs.list({ maxResults: '2', nextToken: p1.nextToken });
    expect(p2.jobs.map((j) => j.id)).toEqual([ids[0]]);
    expect(p2.nextToken).toBeUndefined();
    expect(jobs.list({ order: 'ASCENDING' }).jobs[0].id).toBe(ids[0]);
    expect(jobs.list({ status: 'SUBMITTED' }).jobs.map((j) => j.id)).toEqual([ids[2], ids[1]]);
    expect(() => jobs.list({ maxResults: '21' })).toThrow(expect.objectContaining({ type: 'BadRequestException' }));
    expect(() => jobs.list({ nextToken: '???' })).toThrow('invalid value for nextToken');
    expect(() => jobs.list({ status: 'NOPE' })).toThrow('Replace the value with a JobStatus');
  });
});

describe('buildDetail', () => {
  it('COMPLETE イベントに outputGroupDetails と outputFilePaths を含める', () => {
    const job = {
      id: '1-abc', queue: 'arn:q', status: 'COMPLETE', userMetadata: { k: 'v' },
      outputGroupDetails: [{ outputDetails: [{ durationInMs: 2000, videoDetails: { widthInPx: 640, heightInPx: 360 } }] }],
      warnings: [{ code: 230001, count: 1 }],
    } as unknown as Job;
    expect(buildDetail(job, '123', { outputs: [[{ path: 's3://b/k.mp4', averageBitrate: 1000 }]] })).toMatchObject({
      accountId: '123', queue: 'arn:q', jobId: '1-abc', status: 'COMPLETE', userMetadata: { k: 'v' }, warnings: [{ code: 230001, count: 1 }],
      outputGroupDetails: [{ type: 'FILE_GROUP', outputDetails: [{ outputFilePaths: ['s3://b/k.mp4'], durationInMs: 2000, videoDetails: { widthInPx: 640, heightInPx: 360, averageBitrate: 1000 } }] }],
    });
  });

  it('ERROR イベントに errorCode と errorMessage を含める', () => {
    const job = { id: 'x', queue: 'q', status: 'ERROR', errorCode: 1404, errorMessage: 'nf' } as unknown as Job;
    const d = buildDetail(job, '1');
    expect(d).toMatchObject({ status: 'ERROR', errorCode: 1404, errorMessage: 'nf', userMetadata: {} });
    expect(d).not.toHaveProperty('outputGroupDetails');
    expect(typeof d.timestamp).toBe('number');
  });
});
