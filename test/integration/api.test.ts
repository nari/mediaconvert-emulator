import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import {
  BadRequestException, CancelJobCommand, CreateJobCommand, DescribeEndpointsCommand, GetJobCommand, ListJobsCommand,
  MediaConvertClient, NotFoundException, ProbeCommand,
} from '@aws-sdk/client-mediaconvert';
import { checkContract } from '../contract/check.ts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { videoPacketBytes } from '../../src/probe.ts';
import { FLOCI_URL, aws, ffprobe, generateFixtures, jobSettings, s3, setupBucket, waitForJob } from './helpers.ts';

// EventBridge PutEvents を受けるスタブ（特定のエミュレータに依存せずイベント内容を検証する）
const events: { target: string; entries: { Source: string; DetailType: string; Detail: string; Resources: string[] }[] }[] = [];
const stub = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    events.push({ target: String(req.headers['x-amz-target']), entries: JSON.parse(body).Entries });
    res.writeHead(200, { 'content-type': 'application/x-amz-json-1.1' });
    res.end(JSON.stringify({ FailedEntryCount: 0, Entries: [{ EventId: 'e' }] }));
  });
});
const eventsFor = (jobId: string) =>
  events.flatMap((e) => e.entries).map((e) => ({ ...e, detail: JSON.parse(e.Detail) })).filter((e) => e.detail.jobId === jobId);

let mc: MediaConvertClient;
let bucket: string;
let fixtures: Awaited<ReturnType<typeof generateFixtures>>;
let stop: () => Promise<void>;

beforeAll(async () => {
  await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
  process.env.AWS_ENDPOINT_URL_S3 = FLOCI_URL;
  process.env.AWS_ENDPOINT_URL_EVENTBRIDGE = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  process.env.EVENTBRIDGE_ENABLED = 'true';
  process.env.PORT = '0';
  process.env.LOG_LEVEL = 'warn';
  process.env.WORK_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'mce-work-'));

  fixtures = await generateFixtures();
  bucket = await setupBucket(fixtures.files);
  const { start } = await import('../../src/index.ts');
  const emu = await start();
  stop = emu.stop;
  mc = checkContract(new MediaConvertClient({ ...aws, endpoint: `http://127.0.0.1:${(emu.app.server.address() as AddressInfo).port}` }));
}, 60_000);

afterAll(async () => {
  await stop?.();
  stub.close();
  await fs.rm(fixtures.dir, { recursive: true, force: true });
});

describe('Probe', () => {
  it('実ファイルのメタデータを返す', async () => {
    const { ProbeResults } = await mc.send(new ProbeCommand({ InputFiles: [{ FileUrl: `s3://${bucket}/inputs/sample.mp4` }] }));
    const r = ProbeResults![0];
    expect(r.Container).toMatchObject({ Format: 'mp4' });
    expect(r.Container!.Duration).toBeCloseTo(2, 0);
    expect(r.Container!.BitRate).toBeGreaterThan(0);
    const [video, audio] = r.Container!.Tracks!;
    expect(video).toMatchObject({
      Index: 1, TrackType: 'video', Codec: 'AVC',
      VideoProperties: { Width: 640, Height: 360, FrameRate: { Numerator: 30, Denominator: 1 } },
    });
    expect(audio).toMatchObject({ Index: 2, TrackType: 'audio', Codec: 'AAC', AudioProperties: { Channels: 2, SampleRate: 48000 } });
    expect(r.Metadata).toMatchObject({ MimeType: 'video/mp4' });
    expect(r.Metadata!.FileSize).toBe((await fs.stat(fixtures.files.av)).size);
    expect(r.Metadata!.LastModified).toBeInstanceOf(Date);
    expect(r.TrackMappings).toEqual([{ VideoTrackIndexes: [1], AudioTrackIndexes: [2] }]);
  });

  it('HTTP の URL は BadRequestException', async () => {
    await expect(mc.send(new ProbeCommand({ InputFiles: [{ FileUrl: 'http://169.254.169.254/latest' }] }))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('存在しないファイルは NotFoundException', async () => {
    await expect(mc.send(new ProbeCommand({ InputFiles: [{ FileUrl: `s3://${bucket}/nope.mp4` }] }))).rejects.toBeInstanceOf(NotFoundException);
  });

  it('メディアでないファイルは BadRequestException', async () => {
    await expect(mc.send(new ProbeCommand({ InputFiles: [{ FileUrl: `s3://${bucket}/inputs/broken.mp4` }] }))).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('CreateJob / GetJob', () => {
  it('非同期に変換して S3 に保存し、COMPLETE イベントを発行する', async () => {
    const { Job: created } = await mc.send(new CreateJobCommand(jobSettings(bucket, 'sample.mp4')));
    expect(created).toMatchObject({ Status: 'SUBMITTED', Role: 'arn:aws:iam::000000000000:role/MediaConvertRole', UserMetadata: { purpose: 'test' } });
    expect(created!.CreatedAt).toBeInstanceOf(Date);
    expect(created!.Arn).toBe(`arn:aws:mediaconvert:us-east-1:000000000000:jobs/${created!.Id}`);

    const job = await waitForJob(mc, created!.Id!);
    expect(job).toMatchObject({ Status: 'COMPLETE', Priority: 0 });
    expect(job.Timing!.FinishTime).toBeInstanceOf(Date);
    expect(job.OutputGroupDetails![0].OutputDetails![0]).toMatchObject({ VideoDetails: { WidthInPx: 320, HeightInPx: 180 } });
    expect(job.Messages!.Warning).toEqual([expect.stringContaining('QVBR')]);

    // 出力ファイルを取り出して実際の中身を確認する
    const obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: 'outputs/sample_small.mp4' }));
    const out = path.join(fixtures.dir, 'out.mp4');
    await fs.writeFile(out, await obj.Body!.transformToByteArray());
    const meta = await ffprobe(out);
    expect(meta.streams.map((s: { codec_name: string }) => s.codec_name)).toEqual(['h264', 'aac']);
    expect(meta.streams[0]).toMatchObject({ width: 320, height: 180 });

    const evs = eventsFor(created!.Id!);
    expect(events[0].target).toBe('AWSEvents.PutEvents');
    // 色情報のない入力なので、実機と同じ 2 つの警告が出る
    expect(evs.map((e) => e.detail.status)).toEqual(['PROGRESSING', 'INPUT_INFORMATION', 'NEW_WARNING', 'NEW_WARNING', 'COMPLETE']);
    expect(job.Warnings).toEqual([{ Code: 230001, Count: 1 }, { Code: 230005, Count: 1 }]);
    const complete = evs.at(-1)!;
    expect(complete).toMatchObject({ Source: 'aws.mediaconvert', DetailType: 'MediaConvert Job State Change', Resources: [created!.Arn] });
    expect(complete.detail).toMatchObject({
      jobId: created!.Id, userMetadata: { purpose: 'test' }, accountId: '000000000000',
      outputGroupDetails: [{ type: 'FILE_GROUP', outputDetails: [{ outputFilePaths: [`s3://${bucket}/outputs/sample_small.mp4`], videoDetails: { widthInPx: 320, heightInPx: 180 } }] }],
    });
  });

  it('変換設定が出力ファイルに反映される', async () => {
    const h264 = (extra: Record<string, unknown> = {}) => ({ Codec: 'H_264' as const, H264Settings: { RateControlMode: 'QVBR' as const, MaxBitrate: 1_000_000, ...extra } });
    const aac = (CodingMode: string, SampleRate: number) => [{ CodecSettings: { Codec: 'AAC' as const, AacSettings: { Bitrate: 64000, CodingMode, SampleRate } } }];
    const container = { Container: 'MP4' as const };
    const req = jobSettings(bucket, 'sample.mp4');
    req.Settings.OutputGroups[0].Outputs = [
      // 16:9 の入力を正方形に: DEFAULT はレターボックス（縦横比を保って余白を足す）
      { NameModifier: '_box', ContainerSettings: container, VideoDescription: { Width: 480, Height: 480, CodecSettings: h264() } },
      { NameModifier: '_stretch', ContainerSettings: container, VideoDescription: { Width: 320, Height: 320, ScalingBehavior: 'STRETCH_TO_OUTPUT', CodecSettings: h264() } },
      {
        NameModifier: '_cbr', ContainerSettings: container,
        VideoDescription: {
          Height: 240,
          CodecSettings: { Codec: 'H_264' as const, H264Settings: { RateControlMode: 'CBR' as const, Bitrate: 400_000, FramerateControl: 'SPECIFIED', FramerateNumerator: 15, FramerateDenominator: 1 } },
        },
        AudioDescriptions: aac('CODING_MODE_1_0', 44100),
      },
      { NameModifier: '_audio', ContainerSettings: container, AudioDescriptions: aac('CODING_MODE_2_0', 48000) },
    ] as never;
    const { Job: created } = await mc.send(new CreateJobCommand(req));
    const job = await waitForJob(mc, created!.Id!);
    expect(job.Status).toBe('COMPLETE');

    const probe = async (name: string) => {
      const obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: `outputs/sample${name}.mp4` }));
      const file = path.join(fixtures.dir, `out${name}.mp4`);
      await fs.writeFile(file, await obj.Body!.transformToByteArray());
      const meta = await ffprobe(file);
      const by = (t: string) => meta.streams.find((s: { codec_type: string }) => s.codec_type === t);
      return { meta, video: by('video'), audio: by('audio') };
    };

    const box = await probe('_box');
    expect(box.video).toMatchObject({ codec_name: 'h264', width: 480, height: 480, sample_aspect_ratio: '1:1' });
    expect(box.audio).toBeUndefined(); // AudioDescriptions なしの出力は映像のみ

    const stretch = await probe('_stretch');
    expect(stretch.video).toMatchObject({ width: 320, height: 320, sample_aspect_ratio: '1:1' });

    const cbr = await probe('_cbr');
    expect(cbr.video).toMatchObject({ width: 428, height: 240, r_frame_rate: '15/1' }); // 高さだけ指定は縦横比維持（偶数に丸め）
    expect(cbr.audio).toMatchObject({ codec_name: 'aac', channels: 1, sample_rate: '44100' });
    // CBR はおおむね指定ビットレートに収まる（短尺なので幅を持たせる）
    expect(Number(cbr.video.bit_rate)).toBeGreaterThan(400_000 * 0.5);
    expect(Number(cbr.video.bit_rate)).toBeLessThan(400_000 * 1.5);

    const audio = await probe('_audio');
    expect(audio.video).toBeUndefined();
    expect(audio.audio).toMatchObject({ codec_name: 'aac', channels: 2, sample_rate: '48000' });
    expect(Number(audio.meta.format.duration)).toBeCloseTo(2, 0);
  });

  it('H.264 / AV1 / VP9 の混在ジョブを変換し、Content-Type と中身が設定どおりになる', async () => {
    const req = jobSettings(bucket, 'sample.mp4');
    const base = req.Settings.OutputGroups[0].Outputs[0];
    req.Settings.OutputGroups[0].Outputs = [
      base,
      {
        ...base, NameModifier: '_av1',
        VideoDescription: { Width: 320, CodecSettings: { Codec: 'AV1', Av1Settings: { RateControlMode: 'QVBR', MaxBitrate: 1_000_000, GopSize: 1, GopSizeUnits: 'SECONDS', BitDepth: 'BIT_10' } } },
      },
      {
        NameModifier: '_vp9', ContainerSettings: { Container: 'WEBM' },
        VideoDescription: { Width: 320, CodecSettings: { Codec: 'VP9', Vp9Settings: { RateControlMode: 'VBR', Bitrate: 400_000, QualityTuningLevel: 'MULTI_PASS_HQ' } } },
        AudioDescriptions: [{ CodecSettings: { Codec: 'OPUS', OpusSettings: { Bitrate: 64000, SampleRate: 48000 } } }],
      },
      { ...base, NameModifier: '_vp9', VideoDescription: { Width: 320, CodecSettings: { Codec: 'VP9', Vp9Settings: { RateControlMode: 'VBR', Bitrate: 400_000 } } } },
    ] as never;
    const { Job: created } = await mc.send(new CreateJobCommand(req));
    const job = await waitForJob(mc, created!.Id!);
    expect(job.Status).toBe('COMPLETE');
    for (const d of job.OutputGroupDetails![0].OutputDetails!) {
      expect(d.VideoDetails).toEqual({ WidthInPx: 320, HeightInPx: 180 });
      expect(d.DurationInMs).toBeGreaterThan(1900);
    }
    expect(job.OutputGroupDetails![0].OutputDetails![2].DurationInMs).toBe(2000);

    const fetchOutput = async (name: string) => {
      const obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: `outputs/${name}` }));
      const file = path.join(fixtures.dir, name);
      await fs.writeFile(file, await obj.Body!.transformToByteArray());
      return { type: obj.ContentType, meta: await ffprobe(file) };
    };
    const h264 = await fetchOutput('sample_small.mp4');
    expect(h264.type).toBe('video/mp4');
    expect(h264.meta.streams).toMatchObject([{ codec_name: 'h264' }, { codec_name: 'aac' }]);
    const av1 = await fetchOutput('sample_av1.mp4');
    expect(av1.type).toBe('video/mp4');
    expect(av1.meta.streams).toMatchObject([{ codec_name: 'av1', pix_fmt: 'yuv420p10le' }, { codec_name: 'aac' }]);
    const vp9 = await fetchOutput('sample_vp9.webm');
    expect(vp9.type).toBe('video/webm');
    expect(vp9.meta.format.format_name).toContain('webm');
    expect(vp9.meta.streams).toMatchObject([{ codec_name: 'vp9', width: 320, height: 180 }, { codec_name: 'opus', channels: 2 }]);
    const vp9Mp4 = await fetchOutput('sample_vp9.mp4');
    expect(vp9Mp4.type).toBe('video/mp4');
    expect(vp9Mp4.meta.streams).toMatchObject([{ codec_name: 'vp9' }, { codec_name: 'aac' }]);
    const complete = eventsFor(created!.Id!).at(-1)!;
    expect(complete.detail.outputGroupDetails[0].outputDetails[2].videoDetails.averageBitrate).toBeGreaterThan(0);
  });

  it('VP9 の maxBitrate が bitrate より小さいと、警告のあとで ERROR(1040)', async () => {
    const req = jobSettings(bucket, 'sample.mp4');
    Object.assign(req.Settings.OutputGroups[0].Outputs[0].VideoDescription, {
      CodecSettings: { Codec: 'VP9', Vp9Settings: { RateControlMode: 'VBR', Bitrate: 400_000, MaxBitrate: 200_000 } },
    });
    const { Job: created } = await mc.send(new CreateJobCommand(req));
    const job = await waitForJob(mc, created!.Id!);
    expect(job).toMatchObject({ Status: 'ERROR', ErrorCode: 1040 });
    expect(job.Warnings!.map((w) => w.Code)).toEqual([230001, 230005]);
  });

  it('ビットレートの計測に失敗したら例外にする', async () => {
    await expect(videoPacketBytes(path.join(fixtures.dir, 'nope.webm'))).rejects.toThrow('ffprobe exited');
  });

  it('音声のない動画には無音トラックを付けて COMPLETE（警告 240000）', async () => {
    const { Job: created } = await mc.send(new CreateJobCommand(jobSettings(bucket, 'video-only.mp4')));
    const job = await waitForJob(mc, created!.Id!);
    expect(job.Status).toBe('COMPLETE');
    expect(job.Warnings!.map((w) => w.Code)).toContain(240000);
    const obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: 'outputs/video-only_small.mp4' }));
    const out = path.join(fixtures.dir, 'silent.mp4');
    await fs.writeFile(out, await obj.Body!.transformToByteArray());
    const meta = await ffprobe(out);
    expect(meta.streams[1]).toMatchObject({ codec_name: 'aac', channels: 2, sample_rate: '48000' });
    expect(Number(meta.format.duration)).toBeCloseTo(1, 0);
  });

  it('変換できない入力は ERROR(1010) と ERROR イベント', async () => {
    const { Job: created } = await mc.send(new CreateJobCommand(jobSettings(bucket, 'broken.mp4')));
    const job = await waitForJob(mc, created!.Id!);
    expect(job).toMatchObject({ Status: 'ERROR', ErrorCode: 1010 });
    const ev = eventsFor(created!.Id!).at(-1)!;
    expect(ev.detail).toMatchObject({ status: 'ERROR', errorCode: 1010, errorMessage: job.ErrorMessage });
  });

  it('存在しない入力は ERROR(1404)', async () => {
    const { Job: created } = await mc.send(new CreateJobCommand(jobSettings(bucket, 'missing.mp4')));
    expect(await waitForJob(mc, created!.Id!)).toMatchObject({ Status: 'ERROR', ErrorCode: 1404 });
  });

  it('未対応の設定は BadRequestException でパスを示す', async () => {
    const req = jobSettings(bucket, 'sample.mp4');
    req.Settings.OutputGroups[0].Outputs[0].VideoDescription.CodecSettings = { Codec: 'H_265' } as never;
    const err = await mc.send(new CreateJobCommand(req)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toContain('settings.outputGroups[0].outputs[0].videoDescription.codecSettings.codec="H_265"');
  });

  it('同じ ClientRequestToken の再送は同じジョブを返す', async () => {
    const req = { ...jobSettings(bucket, 'sample.mp4'), ClientRequestToken: `tok-${Date.now()}` };
    const a = await mc.send(new CreateJobCommand(req));
    const b = await mc.send(new CreateJobCommand(req));
    expect(b.Job!.Id).toBe(a.Job!.Id);
    await waitForJob(mc, a.Job!.Id!);
  });

  it('存在しないジョブは NotFoundException', async () => {
    await expect(mc.send(new GetJobCommand({ Id: '1700000000000-abcdef' }))).rejects.toBeInstanceOf(NotFoundException);
    await expect(mc.send(new GetJobCommand({ Id: 'nope' }))).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('ListJobs / CancelJob / DescribeEndpoints', () => {
  it('ジョブ一覧を返す', async () => {
    const { Jobs } = await mc.send(new ListJobsCommand({ MaxResults: 20, Status: 'COMPLETE' }));
    expect(Jobs!.length).toBeGreaterThan(0);
    expect(Jobs!.every((j) => j.Status === 'COMPLETE')).toBe(true);
  });

  it('ジョブをキャンセルでき、終了済みのジョブには何もしない', async () => {
    const { Job: created } = await mc.send(new CreateJobCommand(jobSettings(bucket, 'sample.mp4')));
    await mc.send(new CancelJobCommand({ Id: created!.Id }));
    const job = await waitForJob(mc, created!.Id!);
    expect(job.Status).toBe('CANCELED');
    await mc.send(new CancelJobCommand({ Id: created!.Id }));
  });

  it('DescribeEndpoints は自身の URL を返す', async () => {
    const { Endpoints } = await mc.send(new DescribeEndpointsCommand({}));
    expect(Endpoints![0].Url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });
});
