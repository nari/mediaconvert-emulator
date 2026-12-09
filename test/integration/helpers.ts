import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { CreateBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GetJobCommand, MediaConvertClient, type Job } from '@aws-sdk/client-mediaconvert';

const run = promisify(execFile);

// Floci（S3 / EventBridge / SQS）のエンドポイント
export const FLOCI_URL = process.env.FLOCI_URL ?? 'http://localhost:4566';
export const aws = { region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } };
export const s3 = new S3Client({ ...aws, endpoint: FLOCI_URL, forcePathStyle: true });

// テスト用動画を FFmpeg で生成する（外部素材・著作物に依存しない）
export async function generateFixtures() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mce-fixtures-'));
  const ff = (...args: string[]) => run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
  const files = {
    av: path.join(dir, 'sample.mp4'),
    videoOnly: path.join(dir, 'video-only.mp4'),
    broken: path.join(dir, 'broken.mp4'),
  };
  await ff('-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2', '-shortest', files.av);
  await ff('-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=25:duration=1', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', files.videoOnly);
  await fs.writeFile(files.broken, crypto.randomBytes(64 * 1024));
  return { dir, files };
}

// Floci の起動を待つ（compose の depends_on は起動完了までは待たない）
async function waitForFloci() {
  for (let i = 0; i < 60; i++) {
    if (await fetch(FLOCI_URL).then(() => true, () => false)) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Floci is not reachable at ${FLOCI_URL}`);
}

// ランダム名のバケットを作り、フィクスチャをアップロードする
export async function setupBucket(files: Record<string, string>) {
  await waitForFloci();
  const bucket = `mce-${crypto.randomBytes(4).toString('hex')}`;
  await s3.send(new CreateBucketCommand({ Bucket: bucket }));
  for (const file of Object.values(files)) {
    await s3.send(new PutObjectCommand({ Bucket: bucket, Key: `inputs/${path.basename(file)}`, Body: await fs.readFile(file), ContentType: 'video/mp4' }));
  }
  return bucket;
}

export async function waitForJob(mc: MediaConvertClient, id: string, timeoutMs = 60_000): Promise<Job> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const { Job: job } = await mc.send(new GetJobCommand({ Id: id }));
    if (job && ['COMPLETE', 'ERROR', 'CANCELED'].includes(job.Status!)) return job;
    if (Date.now() > end) throw new Error(`job ${id} did not finish: ${job?.Status}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

export const ffprobe = async (file: string) =>
  JSON.parse((await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file])).stdout);

// MediaConvert の典型的なジョブ設定（SDK の PascalCase）
export const jobSettings = (bucket: string, input: string, overrides: Record<string, unknown> = {}) => ({
  Role: 'arn:aws:iam::000000000000:role/MediaConvertRole',
  UserMetadata: { purpose: 'test' },
  Settings: {
    Inputs: [{ FileInput: `s3://${bucket}/inputs/${input}`, AudioSelectors: { 'Audio Selector 1': { DefaultSelection: 'DEFAULT' as const } } }],
    OutputGroups: [{
      Name: 'File Group',
      OutputGroupSettings: { Type: 'FILE_GROUP_SETTINGS' as const, FileGroupSettings: { Destination: `s3://${bucket}/outputs/` } },
      Outputs: [{
        NameModifier: '_small',
        ContainerSettings: { Container: 'MP4' as const },
        VideoDescription: {
          Width: 320,
          CodecSettings: { Codec: 'H_264' as const, H264Settings: { RateControlMode: 'QVBR' as const, MaxBitrate: 1_000_000 } },
        },
        AudioDescriptions: [{
          CodecSettings: { Codec: 'AAC' as const, AacSettings: { Bitrate: 96000, CodingMode: 'CODING_MODE_2_0' as const, SampleRate: 48000 } },
        }],
      }],
    }],
  },
  ...overrides,
});
