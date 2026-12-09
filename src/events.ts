import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import type { FastifyBaseLogger } from 'fastify';
import type { Config } from './config.ts';
import type { Job } from './jobs.ts';

export type Emit = (job: Job, outputFilePaths?: string[][]) => Promise<void>;

// MediaConvert Job State Change イベントの detail を組み立てる
// https://docs.aws.amazon.com/mediaconvert/latest/ug/mediaconvert_event_list.html
export function buildDetail(job: Job, accountId: string, outputFilePaths: string[][] = []) {
  const detail: Record<string, unknown> = {
    timestamp: Date.now(), // detail.timestamp はエポックミリ秒
    accountId,
    queue: job.queue,
    jobId: job.id,
    status: job.status,
    userMetadata: job.userMetadata ?? {},
  };
  if (job.status === 'COMPLETE') {
    detail.outputGroupDetails = (job.outputGroupDetails ?? []).map((g, gi) => ({
      outputDetails: g.outputDetails.map((d, oi) => ({ outputFilePaths: [outputFilePaths[gi]?.[oi]].filter(Boolean), ...d })),
      type: 'FILE_GROUP',
    }));
  }
  if (job.status === 'ERROR') {
    detail.errorCode = job.errorCode;
    detail.errorMessage = job.errorMessage;
  }
  return detail;
}

// EventBridge へ PutEvents する。無効時は何もしない。送信失敗はジョブを失敗させずログに残す
export function createEmitter(config: Config, log: FastifyBaseLogger): Emit {
  if (!config.eventBridgeEnabled) return async () => {};
  // エンドポイントは AWS_ENDPOINT_URL_EVENTBRIDGE / AWS_ENDPOINT_URL を SDK が自動で解釈する
  const client = new EventBridgeClient({ region: config.region });
  return async (job, outputFilePaths) => {
    try {
      const res = await client.send(new PutEventsCommand({
        Entries: [{
          Source: 'aws.mediaconvert',
          DetailType: 'MediaConvert Job State Change',
          Detail: JSON.stringify(buildDetail(job, config.accountId, outputFilePaths)),
          Resources: [job.arn],
          EventBusName: config.eventBusName,
        }],
      }));
      if (res.FailedEntryCount) log.warn({ jobId: job.id, entries: res.Entries }, 'EventBridge rejected the event');
    } catch (err) {
      log.warn({ err, jobId: job.id, status: job.status }, 'failed to publish EventBridge event');
    }
  };
}
