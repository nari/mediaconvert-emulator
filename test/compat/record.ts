// 実機（AWS）またはエミュレータに同じ一連の操作を流し、生の応答を JSON に記録する。run.sh から呼ぶ
// 環境変数: MC_ENDPOINT（省略で実機）, BUCKET, ROLE_ARN, RUN_ID, OUT, AWS_REGION（認証情報は SDK の既定の取得順）
import fs from 'node:fs/promises';
import {
  CancelJobCommand, CreateJobCommand, DescribeEndpointsCommand, GetJobCommand, ListJobsCommand, MediaConvertClient, ProbeCommand,
} from '@aws-sdk/client-mediaconvert';
import { onRawResponse, type RawResponse } from '../contract/check.ts';
import { jobSettings } from '../integration/helpers.ts';

const env = (k: string) => process.env[k] || (() => { throw new Error(`${k} is required`); })();
const [bucket, role, runId, out] = ['BUCKET', 'ROLE_ARN', 'RUN_ID', 'OUT'].map(env);

const mc = new MediaConvertClient({ region: env('AWS_REGION'), endpoint: process.env.MC_ENDPOINT || undefined, maxAttempts: 1 });
const steps: Record<string, RawResponse> = {};
let current: string | undefined; // 記録先のステップ名。ポーリング中は undefined にして記録しない
onRawResponse(mc, (raw) => {
  if (current) steps[current] = raw;
});

// 1 ステップ = 1 回の API 呼び出し。エラー応答も記録済みなので、例外は握りつぶして次へ進む
async function step<T>(name: string, call: () => Promise<T>): Promise<T | undefined> {
  current = name;
  try {
    return await call();
  } catch (err) {
    if (!steps[name]) console.error(`${name}: no response recorded`, err);
    return undefined;
  } finally {
    current = undefined;
    console.error(`${name}: ${steps[name]?.status ?? '-'} ${steps[name]?.errorType ?? ''}`);
  }
}

// PROGRESSING になった最初の GetJob を記録する
async function progressingJob(name: string, id: string | undefined) {
  if (!id) return;
  for (let i = 0; i < 300; i++) {
    const job = (await step(name, () => mc.send(new GetJobCommand({ Id: id }))))?.Job;
    if (job?.Status !== 'SUBMITTED') return;
    await new Promise((r) => setTimeout(r, 300));
  }
}

// 終了状態になるまで記録せずに待ち、最後の GetJob だけを記録する
async function finalJob(name: string, id: string | undefined, timeoutMs = 300_000) {
  if (!id) return;
  const end = Date.now() + timeoutMs;
  for (;;) {
    const { Job } = await mc.send(new GetJobCommand({ Id: id }));
    if (['COMPLETE', 'ERROR', 'CANCELED'].includes(Job!.Status!) || Date.now() > end) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  await step(name, () => mc.send(new GetJobCommand({ Id: id })));
}

const settings = (input: string, overrides: Record<string, unknown> = {}) =>
  jobSettings(bucket, input, { Role: role, UserMetadata: { compatRun: runId }, ...overrides });
const create = (name: string, input: string) => step(name, () => mc.send(new CreateJobCommand(settings(input))));
const withOutput = (patch: (o: Record<string, any>) => void) => {
  const s = structuredClone(settings('sample.mp4'));
  patch(s.Settings.OutputGroups[0].Outputs[0]);
  return s;
};

await step('describe-endpoints', () => mc.send(new DescribeEndpointsCommand({})));
await step('probe', () => mc.send(new ProbeCommand({ InputFiles: [{ FileUrl: `s3://${bucket}/inputs/sample.mp4` }] })));
await step('probe-video-only', () => mc.send(new ProbeCommand({ InputFiles: [{ FileUrl: `s3://${bucket}/inputs/video-only.mp4` }] })));
await step('probe-missing', () => mc.send(new ProbeCommand({ InputFiles: [{ FileUrl: `s3://${bucket}/inputs/missing.mp4` }] })));

const ok = await create('create-job', 'sample.mp4');
await step('get-job-initial', () => mc.send(new GetJobCommand({ Id: ok?.Job?.Id })));
await step('list-jobs', () => mc.send(new ListJobsCommand({ MaxResults: 1, Order: 'DESCENDING' })));
await finalJob('get-job-complete', ok?.Job?.Id);
await step('cancel-job-complete', () => mc.send(new CancelJobCommand({ Id: ok?.Job?.Id })));
await step('get-job-after-cancel-complete', () => mc.send(new GetJobCommand({ Id: ok?.Job?.Id })));

// 変換中の GetJob と、変換中のキャンセル
const long = await create('create-job-long', 'long.mp4');
await progressingJob('get-job-progressing', long?.Job?.Id);
await step('cancel-job-progressing', () => mc.send(new CancelJobCommand({ Id: long?.Job?.Id })));
await finalJob('get-job-canceled-progressing', long?.Job?.Id);

// Probe のさまざまな入力
for (const f of ['high709.mp4', 'partial.mp4', 'interlaced.mp4', 'hevc10.mp4', 'audio-only.m4a', 'broken.mp4']) {
  await step(`probe-${f}`, () => mc.send(new ProbeCommand({ InputFiles: [{ FileUrl: `s3://${bucket}/inputs/${f}` }] })));
}
// 入力ごとの警告とイベント
for (const f of ['high709.mp4', 'partial.mp4', 'audio-only.m4a']) {
  const j = await create(`create-job-${f}`, f);
  await finalJob(`get-job-${f}`, j?.Job?.Id);
}
// 音声なしの入力で、トラックを明示した場合と、セレクターを定義しない場合
const track = settings('video-only.mp4') as any;
track.Settings.Inputs[0].AudioSelectors['Audio Selector 1'] = { SelectorType: 'TRACK', Tracks: [2] };
track.Settings.OutputGroups[0].Outputs[0].NameModifier = '_track';
const tj = await step('create-job-track-missing', () => mc.send(new CreateJobCommand(track)));
await finalJob('get-job-track-missing', tj?.Job?.Id);

const toCancel = await create('create-job-to-cancel', 'sample.mp4');
await step('cancel-job', () => mc.send(new CancelJobCommand({ Id: toCancel?.Job?.Id })));
await finalJob('get-job-canceled', toCancel?.Job?.Id);

const missing = await create('create-job-missing-input', 'missing.mp4');
await finalJob('get-job-missing-input', missing?.Job?.Id);
const broken = await create('create-job-broken-input', 'broken.mp4');
await finalJob('get-job-broken-input', broken?.Job?.Id);
const videoOnly = await create('create-job-video-only', 'video-only.mp4');
await finalJob('get-job-video-only', videoOnly?.Job?.Id);

// リクエストの段階で弾かれるはずのもの
await step('create-job-invalid-enum', () => mc.send(new CreateJobCommand(withOutput((o) => (o.ContainerSettings.Container = 'NOPE')) as never)));
await step('create-job-invalid-range', () => mc.send(new CreateJobCommand(withOutput((o) => (o.VideoDescription.Width = 8)))));
await step('create-job-no-role', () => mc.send(new CreateJobCommand({ ...settings('sample.mp4'), Role: undefined } as never)));
const invalid = (name: string, patch: (s: any) => void) => {
  const s = structuredClone(settings('sample.mp4')) as any;
  patch(s);
  return step(name, () => mc.send(new CreateJobCommand(s)));
};
await invalid('create-job-invalid-two-ranges', (s) => Object.assign(s.Settings.OutputGroups[0].Outputs[0].VideoDescription, { Width: 8, Height: 9000 }));
await invalid('create-job-invalid-max', (s) => (s.Settings.OutputGroups[0].Outputs[0].VideoDescription.Height = 9000));
await invalid('create-job-no-bitrate', (s) => (s.Settings.OutputGroups[0].Outputs[0].VideoDescription.CodecSettings.H264Settings = { RateControlMode: 'CBR' }));
await invalid('create-job-no-settings', (s) => delete s.Settings);
await invalid('create-job-no-outputgroups', (s) => delete s.Settings.OutputGroups);
await invalid('create-job-bad-queue', (s) => (s.Queue = 'no-such-queue'));
await invalid('create-job-no-selector', (s) => (s.Settings.OutputGroups[0].Outputs[0].AudioDescriptions[0].AudioSourceName = 'Nope'));
await step('list-jobs-bad-max', () => mc.send(new ListJobsCommand({ MaxResults: 21 })));
await step('list-jobs-bad-order', () => mc.send(new ListJobsCommand({ Order: 'SIDEWAYS' as never })));
await step('list-jobs-bad-token', () => mc.send(new ListJobsCommand({ NextToken: '???' })));
await step('cancel-job-not-found', () => mc.send(new CancelJobCommand({ Id: '1700000000000-abcdef' })));
await step('get-job-bad-id', () => mc.send(new GetJobCommand({ Id: 'abc' })));
await step('probe-no-files', () => mc.send(new ProbeCommand({ InputFiles: [] })));
await step('probe-bad-url', () => mc.send(new ProbeCommand({ InputFiles: [{ FileUrl: 'nope' }] })));
await step('get-job-not-found', () => mc.send(new GetJobCommand({ Id: '1700000000000-abcdef' })));

await fs.writeFile(out, JSON.stringify(steps, null, 2) + '\n');
console.error(`wrote ${Object.keys(steps).length} responses to ${out}`);
