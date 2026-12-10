import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { S3Client } from '@aws-sdk/client-s3';
import { describe, expect, it } from 'vitest';
import { download, parseS3Uri, toJobError } from '../../src/s3.ts';
import { colorWarnings, formatOf, toInputDetails, toProbeResult, type Ffprobe } from '../../src/probe.ts';

describe('parseS3Uri', () => {
  it('バケットとキーに分解する', () => {
    expect(parseS3Uri('s3://my-bucket/path/to/file.mp4')).toEqual({ bucket: 'my-bucket', key: 'path/to/file.mp4' });
    expect(parseS3Uri('s3://my-bucket/')).toEqual({ bucket: 'my-bucket', key: '' });
    expect(parseS3Uri('s3://my-bucket')).toEqual({ bucket: 'my-bucket', key: '' });
  });

  it.each(['https://example.com/a.mp4', 'file:///etc/passwd', 's3://', 's3://A_B/x', 'S3://bucket/x', 42, undefined])(
    '不正な URI %s は BadRequest',
    (uri) => {
      expect(() => parseS3Uri(uri)).toThrow(expect.objectContaining({ type: 'BadRequestException', status: 400 }));
    },
  );
});

describe('toJobError', () => {
  it('S3 例外を MediaConvert のエラーコードに変換する', () => {
    expect(toJobError({ name: 'NoSuchKey' }, 's3://b/k').code).toBe(1404);
    expect(toJobError({ name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }, 's3://b/k').code).toBe(1401);
    expect(toJobError(new Error('boom'), 's3://b/k', true).code).toBe(1517);
    expect(toJobError(new Error('boom'), 's3://b/k').code).toBe(1010);
  });
});

describe('download', () => {
  it('HeadObject のサイズが小さくても、実際の受信量が上限を超えたら 1010 で打ち切る', async () => {
    // HeadObject は ContentLength なし、GetObject は 10 バイト返す S3 スタブ
    const s3 = { send: async (cmd: object) => (cmd.constructor.name === 'HeadObjectCommand' ? {} : { Body: Readable.from([Buffer.alloc(6), Buffer.alloc(4)]) }) } as unknown as S3Client;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dl-'));
    try {
      await expect(download(s3, 's3://bucket/in.mp4', path.join(dir, 'in'), 8)).rejects.toMatchObject({ code: 1010 });
      await expect(download(s3, 's3://bucket/in.mp4', path.join(dir, 'in'), 10)).resolves.toBeDefined();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

// ffprobe 9.x の出力から抜粋（testsrc2 + sine の MP4）
const mp4: Ffprobe = {
  streams: [
    {
      index: 0, codec_type: 'video', codec_name: 'h264', width: 1280, height: 720, pix_fmt: 'yuv420p',
      profile: 'Constrained Baseline', level: 31, field_order: 'progressive', color_range: 'tv', codec_tag_string: 'avc1',
      r_frame_rate: '30000/1001', sample_aspect_ratio: '1:1', display_aspect_ratio: '16:9',
      color_primaries: 'bt709', color_transfer: 'bt709', color_space: 'bt709', bit_rate: '1500000', duration: '2.002000',
      tags: { language: 'und' },
    },
    {
      index: 1, codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, channel_layout: 'stereo',
      bit_rate: '128000', duration: '2.000000', tags: { language: 'eng' },
    },
  ],
  format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '2.002000', size: '500000', tags: { major_brand: 'isom' } },
};

describe('toProbeResult', () => {
  it('ffprobe の結果を Probe API の形式に変換する', () => {
    const lastModified = new Date('2026-01-02T03:04:05Z');
    const r = toProbeResult(mp4, { eTag: '"abc"', fileSize: 500000, lastModified, mimeType: 'video/mp4' });
    expect(r).toEqual({
      container: {
        format: 'mp4',
        duration: 2.002,
        bitRate: Math.round((500000 * 8) / 2.002),
        tracks: [
          {
            index: 1, codec: 'AVC', duration: 2.002, trackType: 'video',
            videoProperties: {
              width: 1280, height: 720, bitDepth: 8, bitRate: 1500000,
              frameRate: { numerator: 30000, denominator: 1001 },
              sampleAspectRatio: { numerator: 1, denominator: 1 },
              displayAspectRatio: { numerator: 16, denominator: 9 },
              colorPrimaries: 'ITU_709', transferCharacteristics: 'ITU_709', matrixCoefficients: 'ITU_709',
              codecMetadata: {
                profile: 'Baseline', level: '3.1', chromaSubsampling: '420', scanType: 'Progressive', width: 1280, height: 720, bitDepth: 8,
                sampleAspectRatio: { numerator: 1, denominator: 1 }, displayAspectRatio: { numerator: 16, denominator: 9 },
                codedFrameRate: { numerator: 60000, denominator: 2002 },
                colorPrimaries: 'ITU_709', transferCharacteristics: 'ITU_709', matrixCoefficients: 'ITU_709',
              },
            },
          },
          {
            index: 2, codec: 'AAC', duration: 2, trackType: 'audio',
            audioProperties: { channels: 2, channelLayout: 'stereo', sampleRate: 48000, bitRate: 128000, languageCode: 'eng', frameRate: { numerator: 375, denominator: 8 }, bitDepth: 16 },
          },
        ],
      },
      metadata: { eTag: '"abc"', fileSize: 500000, lastModified: 1767323045, mimeType: 'video/mp4' },
      trackMappings: [{ videoTrackIndexes: [1], audioTrackIndexes: [2] }],
    });
  });

  it('欠損値（N/A・0/0・未知の色空間）は省略する', () => {
    const r = toProbeResult(
      {
        streams: [{ index: 0, codec_type: 'video', codec_name: 'weird', r_frame_rate: '0/0', sample_aspect_ratio: '0:1', color_primaries: 'unknown', duration: 'N/A' }],
        format: { format_name: 'unknownfmt', duration: 'N/A' },
      },
      {},
    );
    expect(r.container).toEqual({ tracks: [{ index: 1, codec: 'UNKNOWN', trackType: 'video', videoProperties: {} }] });
    expect(r.metadata).toEqual({});
    expect(r.trackMappings).toEqual([{ videoTrackIndexes: [1] }]);
  });

  it('音声なし動画では audioTrackIndexes を返さない', () => {
    const r = toProbeResult({ ...mp4, streams: [mp4.streams![0]] }, {});
    expect(r.trackMappings).toEqual([{ videoTrackIndexes: [1] }]);
  });

  it('追加の色 enum、表示順の fieldOrder、data track の言語を返す', () => {
    const video = mp4.streams![0];
    const result = toProbeResult({ streams: [
      { ...video, field_order: 'bt', color_primaries: 'ebu3213', color_transfer: 'log316', color_space: 'ictcp' },
      { index: 1, codec_type: 'data', codec_name: 'bin_data', tags: { language: 'jpn' } },
    ] }, {});
    const v = result.container.tracks[0] as Record<string, any>;
    expect(v.videoProperties).toMatchObject({
      colorPrimaries: 'EBU_3213_E', transferCharacteristics: 'LOC10_2_5', matrixCoefficients: 'ITU_2100ICtCp',
      codecMetadata: { fieldOrder: 'TopFieldFirst' },
    });
    expect(result.container.tracks[1]).toMatchObject({ dataProperties: { languageCode: 'jpn' } });

    const fieldOrder = (order: string) => (toProbeResult({ streams: [{ ...video, field_order: order }] }, {}).container.tracks[0] as Record<string, any>).videoProperties.codecMetadata.fieldOrder;
    expect(fieldOrder('tt')).toBe('TopFieldFirst');
    expect(fieldOrder('tb')).toBe('BottomFieldFirst');
    expect(fieldOrder('bb')).toBe('BottomFieldFirst');
    expect(fieldOrder('unknown')).toBeUndefined();
  });

  it.each([
    ['bt470m', 'ITU_470M'], ['gamma22', 'ITU_470M'], ['bt470bg', 'ITU_470BG'], ['gamma28', 'ITU_470BG'],
    ['log100', 'LOG10_2'], ['bt1361e', 'ITU_1361'],
  ])('FFmpeg transfer %s を Probe enum %s に変換する', (color_transfer, expected) => {
    const video = { ...mp4.streams![0], color_transfer };
    const track = toProbeResult({ streams: [video] }, {}).container.tracks[0] as Record<string, any>;
    expect(track.videoProperties.transferCharacteristics).toBe(expected);
  });

  it.each([
    ['chroma-derived-nc', 'CD_NCL'], ['chroma-derived-c', 'CD_CL'],
  ])('FFmpeg matrix %s を Probe enum %s に変換する', (color_space, expected) => {
    const video = { ...mp4.streams![0], color_space };
    const track = toProbeResult({ streams: [video] }, {}).container.tracks[0] as Record<string, any>;
    expect(track.videoProperties.matrixCoefficients).toBe(expected);
  });
});

describe('入力の情報と警告', () => {
  it('INPUT_INFORMATION の inputDetails を組み立てる', () => {
    expect(toInputDetails(mp4, 's3://b/k')).toEqual([{
      id: 1, uri: 's3://b/k',
      video: [{ bitDepth: 8, codec: 'H_264', colorFormat: 'YUV_420', fourCC: 'avc1', frameRate: 29.97, height: 720, interlaceMode: 'PROGRESSIVE', sar: '1:1', standard: 'UNSPECIFIED', streamId: 1, width: 1280 }],
      audio: [{ channels: 2, codec: 'AAC', language: 'ENG', sampleRate: 48000, streamId: 2 }],
    }]);
  });

  it('色情報が欠けていれば警告コードを返す', () => {
    const video = mp4.streams![0];
    const codes = (patch: object) => colorWarnings({ streams: [{ ...video, ...patch }] });
    expect(codes({})).toEqual([]);
    expect(codes({ color_space: undefined, color_transfer: 'unknown' })).toEqual([230001]);
    expect(codes({ color_range: undefined })).toEqual([230005]);
    expect(colorWarnings({ streams: [mp4.streams![1]] })).toEqual([]);
  });
});

describe('formatOf', () => {
  it.each([
    ['mov,mp4,m4a,3gp,3g2,mj2', 'qt  ', [], 'quicktime'],
    ['mov,mp4,m4a,3gp,3g2,mj2', '3gp5', [], 'three_gp'],
    ['matroska,webm', undefined, ['vp9', 'opus'], 'webm'],
    ['matroska,webm', undefined, ['h264', 'aac'], 'matroska'],
    ['mpegts', undefined, [], 'mpegts'],
    ['wav', undefined, [], 'wave'],
  ])('%s (%s) → %s', (format_name, brand, codecs, expected) => {
    const ff: Ffprobe = {
      format: { format_name, tags: brand ? { major_brand: brand } : undefined },
      streams: (codecs as string[]).map((c, i) => ({ index: i, codec_name: c })),
    };
    expect(formatOf(ff)).toBe(expected);
  });
});
