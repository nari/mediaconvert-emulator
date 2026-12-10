import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import type { FastifyBaseLogger } from 'fastify';
import { LOCAL_CREDENTIALS, type Config } from './config.ts';
import type { Job } from './jobs.ts';

// status: ジョブの状態とは別のイベント（INPUT_INFORMATION など）。fields: detail に足す項目。outputs: COMPLETE の出力ごとの情報
export type JobEvent = { status?: string; fields?: object; outputs?: { path: string; averageBitrate?: number }[][] };
export type Emit = (job: Job, event?: JobEvent) => Promise<void>;

// MediaConvert Job State Change イベントの detail を組み立てる
// https://docs.aws.amazon.com/mediaconvert/latest/ug/mediaconvert_event_list.html
export function buildDetail(job: Job, accountId: string, event: JobEvent = {}) {
  const status = event.status ?? job.status;
  const detail: Record<string, unknown> = {
    timestamp: Date.now(), // detail.timestamp はエポックミリ秒
    accountId,
    queue: job.queue,
    jobId: job.id,
    status,
    userMetadata: job.userMetadata ?? {},
    ...event.fields,
  };
  if (status === 'COMPLETE') {
    detail.outputGroupDetails = (job.outputGroupDetails ?? []).map((g, gi) => ({
      outputDetails: g.outputDetails.map((d, oi) => {
        const out = event.outputs?.[gi]?.[oi];
        return {
          outputFilePaths: out ? [out.path] : [],
          ...d,
          ...(d.videoDetails && { videoDetails: { ...d.videoDetails, averageBitrate: out?.averageBitrate } }),
        };
      }),
      type: 'FILE_GROUP',
    }));
    if (job.warnings) detail.warnings = job.warnings;
  }
  if (status === 'ERROR') {
    detail.errorCode = job.errorCode;
    detail.errorMessage = job.errorMessage;
  }
  return detail;
}

// EventBridge へ PutEvents する。無効時は何もしない。送信失敗はジョブを失敗させずログに残す
export function createEmitter(config: Config, log: FastifyBaseLogger): Emit {
  if (!config.eventBridgeEnabled) return async () => {};
  const client = new EventBridgeClient({ region: config.region, endpoint: config.eventBridgeEndpoint, credentials: LOCAL_CREDENTIALS });
  return async (job, event) => {
    try {
      const res = await client.send(new PutEventsCommand({
        Entries: [{
          Source: 'aws.mediaconvert',
          DetailType: 'MediaConvert Job State Change',
          Detail: JSON.stringify(buildDetail(job, config.accountId, event)),
          Resources: [job.arn],
          EventBusName: config.eventBusName,
        }],
      }));
      if (res.FailedEntryCount) log.warn({ jobId: job.id, entries: res.Entries }, 'EventBridge rejected the event');
    } catch (err) {
      log.warn({ err, jobId: job.id, status: event?.status ?? job.status }, 'failed to publish EventBridge event');
    }
  };
}
