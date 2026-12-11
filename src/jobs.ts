import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { S3Client } from '@aws-sdk/client-s3';
import type { FastifyBaseLogger } from 'fastify';
import type { Config } from './config.ts';
import { badRequest, ErrorCode, JobError, notFound } from './errors.ts';
import type { Emit, JobEvent } from './events.ts';
import { buildArgs, resolveStreams, runFfmpeg } from './ffmpeg.ts';
import { colorWarnings, runFfprobe, toInputDetails, videoPacketBytes, WARNINGS } from './probe.ts';
import { download, upload } from './s3.ts';
import { validateCreateJob, type Plan } from './settings.ts';

export type JobStatus = 'SUBMITTED' | 'PROGRESSING' | 'COMPLETE' | 'CANCELED' | 'ERROR';

// GetJob などで返す Job（ワイヤ上の camelCase）
export type Job = {
  id: string;
  arn: string;
  status: JobStatus;
  createdAt: number;
  role: string;
  queue: string;
  settings: unknown;
  userMetadata?: Record<string, string>;
  clientRequestToken?: string;
  timing: { submitTime: number; startTime?: number; finishTime?: number };
  currentPhase?: 'PROBING' | 'TRANSCODING' | 'UPLOADING';
  jobPercentComplete?: number;
  errorCode?: number;
  errorMessage?: string;
  outputGroupDetails?: { outputDetails: { durationInMs?: number; videoDetails?: { widthInPx: number; heightInPx: number } }[] }[];
  messages?: { info: string[]; warning: string[] };
  warnings?: { code: number; count: number }[];
  [extra: string]: unknown;
};

type Record_ = { job: Job; plan: Plan; ctrl: AbortController; done?: Promise<void> };

const TRANSITIONS: Record<JobStatus, JobStatus[]> = {
  SUBMITTED: ['PROGRESSING', 'CANCELED', 'ERROR'],
  PROGRESSING: ['COMPLETE', 'ERROR', 'CANCELED'],
  COMPLETE: [],
  ERROR: [],
  CANCELED: [],
};

// 不正な状態遷移はバグなので例外にする
export function transition(job: Job, to: JobStatus) {
  if (!TRANSITIONS[job.status].includes(to)) throw new Error(`invalid job transition ${job.status} -> ${to}`);
  job.status = to;
}

// 実機と同じ文面で enum の不正値を弾く
function checkEnum(field: string, value: string | undefined, type: string, values: string[]) {
  if (value === undefined || values.includes(value)) return;
  throw badRequest(`You specified an invalid type for '${field}'. Replace the value with a ${type} (Valid values: ${values.map((v) => `'${v}'`).join(', ')}), or remove '${field}' (if optional), then resubmit your request. For more information, see the MediaConvert API reference: https://docs.aws.amazon.com/mediaconvert/latest/apireference/resources.html`);
}

const now = () => Math.floor(Date.now() / 1000);
const IDEMPOTENCY_WINDOW_MS = 60_000;

// Matroska の tags.DURATION（HH:MM:SS.nnnnnnnnn）を秒にする
export function durationTagSeconds(value?: string): number | undefined {
  const match = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(value ?? '');
  if (!match) return undefined;
  const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  return Number.isFinite(seconds) ? seconds : undefined;
}

export function packetAverageBitrate(bytes: number, seconds: number): number | undefined {
  return bytes >= 0 && seconds > 0 ? Math.floor(bytes * 8 / seconds) : undefined;
}

export class JobManager {
  private readonly records = new Map<string, Record_>();
  private readonly tokens = new Map<string, { id: string; at: number }>();
  private readonly queue: string[] = [];
  private running = 0;
  private shuttingDown = false;
  private readonly config: Config;
  private readonly s3: S3Client;
  private readonly emit: Emit;
  private readonly log: FastifyBaseLogger;

  constructor(config: Config, s3: S3Client, emit: Emit, log: FastifyBaseLogger) {
    this.config = config;
    this.s3 = s3;
    this.emit = emit;
    this.log = log;
  }

  create(body: unknown): Job {
    const plan = validateCreateJob(body);
    const req = body as { role: string; settings: unknown; clientRequestToken?: string; userMetadata?: Record<string, string>; queue?: string };

    // 成功リクエストから 1 分以内の同一トークンは元のジョブを返す（CreateJobRequest.ClientRequestToken の仕様）
    for (const [t, v] of this.tokens) if (Date.now() - v.at >= IDEMPOTENCY_WINDOW_MS) this.tokens.delete(t);
    const token = req.clientRequestToken;
    const prev = token ? this.tokens.get(token) : undefined;
    if (prev) return this.records.get(prev.id)!.job;

    const id = `${Date.now()}-${crypto.randomBytes(4).toString('hex').slice(0, 6)}`;
    const { region, accountId } = this.config;
    const job: Job = {
      id,
      arn: `arn:aws:mediaconvert:${region}:${accountId}:jobs/${id}`,
      status: 'SUBMITTED',
      createdAt: now(),
      role: req.role,
      queue: req.queue ?? `arn:aws:mediaconvert:${region}:${accountId}:queues/Default`,
      settings: req.settings,
      userMetadata: req.userMetadata,
      clientRequestToken: token,
      timing: { submitTime: now() },
      messages: { info: plan.info, warning: plan.warnings },
      // 実機が必ず返す既定値（リクエストで指定されたものは下で上書きする）
      accelerationSettings: { mode: 'DISABLED' },
      accelerationStatus: 'NOT_APPLICABLE',
      billingTagsSource: 'JOB',
      priority: 0,
      shareStatus: 'NOT_SHARED',
      statusUpdateInterval: 'SECONDS_60',
    };
    for (const k of ['priority', 'statusUpdateInterval', 'billingTagsSource', 'accelerationSettings', 'simulateReservedQueue'] as const) {
      const v = (body as Record<string, unknown>)[k];
      if (v != null) job[k] = v;
    }
    this.records.set(id, { job, plan, ctrl: new AbortController() });
    if (token) this.tokens.set(token, { id, at: Date.now() });
    this.queue.push(id);
    const submitted = structuredClone(job); // CreateJob は SUBMITTED 時点の状態を返す
    this.pump();
    return submitted;
  }

  get(id: string): Job {
    return this.find(id).job;
  }

  private find(id: string): Record_ {
    if (!/^\d{13}-\w{6}$/.test(id)) throw badRequest("You specified an invalid value for id. The resource ID must match the format '\\d{13}-\\w{6}'.");
    const rec = this.records.get(id);
    if (!rec) throw notFound('The resource you specified in id was not found.');
    return rec;
  }

  list(q: { maxResults?: string; nextToken?: string; order?: string; status?: string; queue?: string }) {
    const max = q.maxResults === undefined ? 20 : Number(q.maxResults);
    if (!Number.isInteger(max) || max < 1 || max > 20) throw badRequest(`You specified an invalid value for maxResults: '${q.maxResults}'. Valid values are from 1 to 20.`);
    checkEnum('order', q.order, 'Order', ['ASCENDING', 'DESCENDING']);
    checkEnum('status', q.status, 'JobStatus', Object.keys(TRANSITIONS));
    const token = q.nextToken === undefined ? '0' : Buffer.from(q.nextToken, 'base64url').toString();
    if (!/^\d+$/.test(token)) throw badRequest('You specified an invalid value for nextToken. Remove the nextToken field and resubmit your request.');

    const offset = Number(token);

    let jobs = [...this.records.values()].map((r) => r.job);
    if (q.order !== 'ASCENDING') jobs.reverse(); // 既定は新しい順
    if (q.status) jobs = jobs.filter((j) => j.status === q.status);
    if (q.queue) jobs = jobs.filter((j) => j.queue === q.queue || j.queue.endsWith(`/${q.queue}`));
    const page = jobs.slice(offset, offset + max);
    const next = offset + max < jobs.length ? Buffer.from(String(offset + max)).toString('base64url') : undefined;
    return { jobs: page, nextToken: next };
  }

  // 終了済みのジョブには何もしない（実機も 202 を返す）
  cancel(id: string) {
    const rec = this.find(id);
    const { job } = rec;
    if (job.status === 'SUBMITTED') {
      // 実機と同じく、実行前の取り消しではイベントを出さない
      this.queue.splice(this.queue.indexOf(id), 1);
      this.finish(rec, 'CANCELED');
    } else if (job.status === 'PROGRESSING') {
      rec.ctrl.abort('canceled'); // 実行中ワーカーが CANCELED に遷移させる
    }
  }

  // 受付を止め、待機中・実行中のジョブを ERROR にして終了を待つ
  async shutdown() {
    this.shuttingDown = true;
    for (const id of this.queue.splice(0)) {
      const rec = this.records.get(id)!;
      this.finish(rec, 'ERROR', new JobError(ErrorCode.UNEXPECTED, 'The emulator is shutting down'));
    }
    const running = [...this.records.values()].filter((r) => r.done);
    for (const r of running) r.ctrl.abort('shutdown');
    await Promise.allSettled(running.map((r) => r.done));
  }

  private pump() {
    while (!this.shuttingDown && this.running < this.config.maxConcurrentJobs && this.queue.length) {
      let next = 0;
      for (let i = 1; i < this.queue.length; i++) {
        const priority = Number(this.records.get(this.queue[i])!.job.priority);
        const current = Number(this.records.get(this.queue[next])!.job.priority);
        if (priority > current) next = i;
      }
      const rec = this.records.get(this.queue.splice(next, 1)[0])!;
      // キューから外すと同時に PROGRESSING にし、SUBMITTED なのにキューにいない瞬間を作らない
      transition(rec.job, 'PROGRESSING');
      rec.job.timing.startTime = now();
      rec.job.currentPhase = 'PROBING';
      rec.job.jobPercentComplete = 0;
      this.running++;
      rec.done = this.run(rec).finally(() => {
        this.running--;
        rec.done = undefined;
        this.pump();
      });
    }
  }

  private finish(rec: Record_, status: JobStatus, err?: JobError) {
    transition(rec.job, status);
    rec.job.timing.finishTime = now();
    delete rec.job.currentPhase;
    delete rec.job.jobPercentComplete; // 実機は終了後のジョブでは返さない
    if (err) {
      rec.job.errorCode = err.code;
      rec.job.errorMessage = err.message;
    }
  }

  private async run(rec: Record_) {
    const { job, plan } = rec;
    const signal = AbortSignal.any([rec.ctrl.signal, AbortSignal.timeout(this.config.jobTimeoutSeconds * 1000)]);
    const log = this.log.child({ jobId: job.id });
    const outputs: NonNullable<JobEvent['outputs']> = [];
    let dir: string | undefined;
    try {
      await this.emit(job);
      dir = await fs.mkdtemp(path.join(this.config.workDir, 'job-'));

      const input = path.join(dir, 'input');
      await download(this.s3, plan.inputUri, input, this.config.maxInputFileSizeBytes, signal);
      signal.throwIfAborted();
      const ff = await runFfprobe(input, signal).catch((err: unknown) => {
        if (signal.aborted) throw err;
        throw new JobError(ErrorCode.FILE_ACCESS, `Unable to open input file [${plan.inputUri}]: [Failed probe/open: [No parser found for container]]`);
      });
      const duration = Number(ff.format?.duration) || 0;

      const streams = plan.outputs.map((out) => resolveStreams(ff, out));
      const codes = colorWarnings(ff);
      if (streams.some((s) => s.silence)) codes.push(240000);
      if (codes.length) job.warnings = codes.map((code) => ({ code, count: 1 }));
      await this.emit(job, { status: 'INPUT_INFORMATION', fields: { inputDetails: toInputDetails(ff, plan.inputUri) } });
      for (const code of codes) {
        await this.emit(job, { status: 'NEW_WARNING', fields: { warningCode: code, warningMessage: WARNINGS[code] } });
      }

      job.currentPhase = 'TRANSCODING';
      const files: string[] = [];
      for (const [i, out] of plan.outputs.entries()) {
        const file = path.join(dir, `out-${i}`);
        await runFfmpeg(buildArgs(input, file, out, streams[i], this.config.ffmpegThreads), signal, (sec) => {
          const frac = duration > 0 ? Math.min(sec / duration, 1) : 0;
          job.jobPercentComplete = Math.min(99, Math.floor(((i + frac) / plan.outputs.length) * 100));
        });
        files.push(file);
      }

      // 出力の実測値で outputGroupDetails を作る
      const details: NonNullable<Job['outputGroupDetails']> = [];
      for (const [i, out] of plan.outputs.entries()) {
        const meta = await runFfprobe(files[i], signal);
        const v = meta.streams?.find((s) => s.codec_type === 'video');
        const dur = Number(v?.duration) || durationTagSeconds(v?.tags?.DURATION) || Number(meta.format?.duration); // 実機の durationInMs は映像の長さ
        let averageBitrate = Number(v?.bit_rate) || undefined;
        if (v && !averageBitrate) {
          // WebM は bit_rate がない。計測の失敗では変換済みのジョブを失敗させない
          const bytes = await videoPacketBytes(files[i], signal).catch((err: unknown) => {
            signal.throwIfAborted();
            log.warn({ err: String(err) }, 'failed to measure the video bitrate');
            return 0;
          });
          averageBitrate = packetAverageBitrate(bytes, dur) || undefined;
        }
        (outputs[out.groupIndex] ??= [])[out.outputIndex] = {
          path: `s3://${out.destination.bucket}/${out.destination.key}`,
          averageBitrate,
        };
        (details[out.groupIndex] ??= { outputDetails: [] }).outputDetails[out.outputIndex] = {
          durationInMs: Number.isFinite(dur) ? Math.floor(dur * 1000) : undefined,
          ...(v?.width && v.height ? { videoDetails: { widthInPx: v.width, heightInPx: v.height } } : {}),
        };
      }

      job.currentPhase = 'UPLOADING';
      for (const [i, out] of plan.outputs.entries()) {
        await upload(this.s3, files[i], out.destination, out.container === 'WEBM' ? 'video/webm' : 'video/mp4', signal);
      }

      // すべての出力が S3 に保存されてから COMPLETE にする
      job.outputGroupDetails = details;
      this.finish(rec, 'COMPLETE');
      log.info('job complete');
    } catch (err) {
      const reason = rec.ctrl.signal.aborted ? rec.ctrl.signal.reason : signal.aborted ? 'timeout' : undefined;
      if (reason === 'canceled') {
        this.finish(rec, 'CANCELED');
      } else {
        const jobErr = reason === 'timeout'
          ? new JobError(ErrorCode.TIMEOUT, `The job exceeded JOB_TIMEOUT_SECONDS (${this.config.jobTimeoutSeconds}s)`)
          : reason === 'shutdown'
            ? new JobError(ErrorCode.UNEXPECTED, 'The emulator is shutting down')
            : err instanceof JobError ? err : new JobError(ErrorCode.UNEXPECTED, `Unexpected error: ${String(err)}`);
        this.finish(rec, 'ERROR', jobErr);
        log.warn({ errorCode: jobErr.code, err: jobErr.message }, 'job failed');
      }
    } finally {
      if (dir) await fs.rm(dir, { recursive: true, force: true });
    }
    await this.emit(job, { outputs });
  }
}
