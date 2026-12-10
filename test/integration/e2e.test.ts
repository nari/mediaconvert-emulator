import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { HeadObjectCommand } from '@aws-sdk/client-s3';
import { CreateJobCommand, MediaConvertClient, ProbeCommand } from '@aws-sdk/client-mediaconvert';
import { EventBridgeClient, PutRuleCommand, PutTargetsCommand } from '@aws-sdk/client-eventbridge';
import { CreateQueueCommand, GetQueueAttributesCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { checkContract } from '../contract/check.ts';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { FLOCI_URL, aws, generateFixtures, jobSettings, s3, setupBucket, waitForJob } from './helpers.ts';

// E2E: S3 アップロード → Probe → CreateJob → 変換 → S3 保存 → EventBridge ルール経由で SQS に COMPLETE が届く
// MEDIACONVERT_URL があればそのエミュレータ（配布する Docker イメージ）を、なければ src をプロセス内で起動して検証する
let stop: (() => Promise<void>) | undefined;
let fixtures: Awaited<ReturnType<typeof generateFixtures>>;
let mcEndpoint: string;

beforeAll(async () => {
  // S3 も EventBridge も Floci に向ける（AWS_ENDPOINT_URL のみで全サービス切り替え）
  process.env.AWS_ENDPOINT_URL = FLOCI_URL;
  process.env.EVENTBRIDGE_ENABLED = 'true';
  process.env.PORT = '0';
  process.env.LOG_LEVEL = 'warn';
  process.env.WORK_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'mce-work-'));
  fixtures = await generateFixtures();
  if (process.env.MEDIACONVERT_URL) {
    mcEndpoint = process.env.MEDIACONVERT_URL;
    return;
  }
  const { start } = await import('../../src/index.ts');
  const emu = await start();
  stop = emu.stop;
  mcEndpoint = `http://127.0.0.1:${(emu.app.server.address() as AddressInfo).port}`;
}, 60_000);

afterAll(async () => {
  await stop?.();
  await fs.rm(fixtures.dir, { recursive: true, force: true });
});

it('アップロードから完了通知までの一連のフロー', async () => {
  const bucket = await setupBucket({ av: fixtures.files.av });
  const eb = new EventBridgeClient({ ...aws, endpoint: FLOCI_URL });
  const sqs = new SQSClient({ ...aws, endpoint: FLOCI_URL });
  const { QueueUrl } = await sqs.send(new CreateQueueCommand({ QueueName: `${bucket}-events` }));
  const { Attributes } = await sqs.send(new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ['QueueArn'] }));
  const rule = `${bucket}-complete`;
  await eb.send(new PutRuleCommand({
    Name: rule,
    EventPattern: JSON.stringify({ source: ['aws.mediaconvert'], 'detail-type': ['MediaConvert Job State Change'], detail: { status: ['COMPLETE'] } }),
  }));
  await eb.send(new PutTargetsCommand({ Rule: rule, Targets: [{ Id: 'sqs', Arn: Attributes!.QueueArn }] }));

  const mc = checkContract(new MediaConvertClient({ ...aws, endpoint: mcEndpoint }));
  const input = `s3://${bucket}/inputs/sample.mp4`;
  const { ProbeResults } = await mc.send(new ProbeCommand({ InputFiles: [{ FileUrl: input }] }));
  expect(ProbeResults![0].Container!.Tracks).toHaveLength(2);

  const { Job: created } = await mc.send(new CreateJobCommand(jobSettings(bucket, 'sample.mp4')));
  const job = await waitForJob(mc, created!.Id!);
  expect(job.Status).toBe('COMPLETE');
  const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: 'outputs/sample_small.mp4' }));
  expect(head.ContentLength).toBeGreaterThan(0);

  const { Messages } = await sqs.send(new ReceiveMessageCommand({ QueueUrl, WaitTimeSeconds: 10 }));
  const event = JSON.parse(Messages![0].Body!);
  expect(event).toMatchObject({
    source: 'aws.mediaconvert',
    'detail-type': 'MediaConvert Job State Change',
    detail: {
      status: 'COMPLETE', jobId: created!.Id,
      outputGroupDetails: [{ type: 'FILE_GROUP', outputDetails: [{ outputFilePaths: [`s3://${bucket}/outputs/sample_small.mp4`] }] }],
    },
  });
}, 120_000);
