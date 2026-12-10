import { describe, expect, it } from 'vitest';
import { validateCreateJob } from '../../src/settings.ts';
import { buildArgs, resolveStreams, scaleFilter } from '../../src/ffmpeg.ts';

// AWS コンソールの「Export JSON」相当の典型的なジョブ（既定値のフィールドを多く含む）
const consoleJob = () => ({
  role: 'arn:aws:iam::000000000000:role/MediaConvert',
  userMetadata: { app: 'test' },
  settings: {
    timecodeConfig: { source: 'ZEROBASED' },
    followSource: 1,
    inputs: [{
      fileInput: 's3://in-bucket/videos/source.mov',
      audioSelectors: { 'Audio Selector 1': { defaultSelection: 'DEFAULT' } },
      videoSelector: {},
      timecodeSource: 'ZEROBASED',
    }],
    outputGroups: [{
      name: 'File Group',
      outputGroupSettings: { type: 'FILE_GROUP_SETTINGS', fileGroupSettings: { destination: 's3://out-bucket/encoded/' } },
      outputs: [{
        nameModifier: '_720p',
        containerSettings: { container: 'MP4', mp4Settings: {} },
        videoDescription: {
          width: 1280,
          afdSignaling: 'NONE',
          codecSettings: {
            codec: 'H_264',
            h264Settings: { rateControlMode: 'QVBR', maxBitrate: 5000000, sceneChangeDetect: 'TRANSITION_DETECTION', qvbrSettings: { qvbrQualityLevel: 7 } },
          },
        },
        audioDescriptions: [{
          audioSourceName: 'Audio Selector 1',
          codecSettings: { codec: 'AAC', aacSettings: { bitrate: 96000, codingMode: 'CODING_MODE_2_0', sampleRate: 48000 } },
        }],
      }],
    }],
  },
});

const expectBadRequest = (body: unknown, ...messages: string[]) => {
  try {
    validateCreateJob(body);
  } catch (e) {
    expect(e).toMatchObject({ type: 'BadRequestException', status: 400 });
    for (const m of messages) expect((e as Error).message).toContain(m);
    return;
  }
  throw new Error('BadRequestException が投げられなかった');
};

describe('validateCreateJob', () => {
  it('コンソール書き出し形式のジョブを出力計画に変換する', () => {
    const plan = validateCreateJob(consoleJob());
    expect(plan.inputUri).toBe('s3://in-bucket/videos/source.mov');
    expect(plan.outputs).toEqual([{
      groupIndex: 0,
      outputIndex: 0,
      destination: { bucket: 'out-bucket', key: 'encoded/source_720p.mp4' },
      video: { stretch: false, cbr: false, width: 1280, height: undefined, bitrate: undefined, maxBitrate: 5000000, bufSize: undefined, crf: 23, profile: undefined, level: undefined, bFrames: undefined, refs: undefined },
      audio: { selectorName: 'Audio Selector 1', selector: {}, bitrate: 96000, sampleRate: 48000, channels: 2 },
    }]);
    expect(plan.warnings).toEqual([expect.stringContaining('QVBR is approximated with x264 CRF 23')]);
    expect(plan.info).toEqual(expect.arrayContaining([expect.stringContaining('afdSignaling="NONE"')]));
  });

  it('destination にファイル名があればそれをベース名にし、extension を反映する', () => {
    const job = consoleJob();
    job.settings.outputGroups[0].outputGroupSettings.fileGroupSettings.destination = 's3://out-bucket/a/b/movie';
    (job.settings.outputGroups[0].outputs[0] as Record<string, unknown>).extension = 'm4v';
    expect(validateCreateJob(job).outputs[0].destination).toEqual({ bucket: 'out-bucket', key: 'a/b/movie_720p.m4v' });
  });

  it('未対応の設定はパスを列挙して 400 にする（黙って無視しない）', () => {
    const job = consoleJob() as Record<string, any>;
    job.settings.outputGroups[0].outputGroupSettings.type = 'HLS_GROUP_SETTINGS';
    job.settings.inputs[0].inputClippings = [{ startTimecode: '00:00:01:00' }];
    expectBadRequest(job, 'settings.inputs[0].inputClippings is not supported', 'outputGroupSettings.type="HLS_GROUP_SETTINGS" is not supported');
  });

  it('no-op 対象でも効果のある値は 400 にする', () => {
    const job = consoleJob() as Record<string, any>;
    job.settings.outputGroups[0].outputs[0].videoDescription.afdSignaling = 'AUTO';
    job.settings.outputGroups[0].outputs[0].videoDescription.codecSettings.codec = 'H_265';
    expectBadRequest(job, 'afdSignaling="AUTO" is not supported', 'codec="H_265" is not supported');
  });

  it.each([
    [{ settings: {} }, "The 'role' field is required."],
    [{ role: 'r' }, "The 'settings' field is required."],
    [{ role: 'r', settings: { inputs: [], outputGroups: [] } }, 'exactly one input'],
    [{ role: 'r', jobTemplate: 'tpl', settings: {} }, 'request.jobTemplate is not supported'],
  ])('不正なリクエスト %j', (body, message) => expectBadRequest(body, message));

  it('HTTP 入力は SSRF 対策で拒否する', () => {
    const job = consoleJob();
    job.settings.inputs[0].fileInput = 'https://169.254.169.254/latest/meta-data';
    expectBadRequest(job, 'fileInput must be an s3://bucket/key URI');
  });

  it('同じグループに複数出力があれば nameModifier が必須', () => {
    const job = consoleJob() as Record<string, any>;
    const out = job.settings.outputGroups[0].outputs[0];
    job.settings.outputGroups[0].outputs = [{ ...out, nameModifier: undefined }, { ...out, nameModifier: undefined }];
    expectBadRequest(job, 'nameModifier is required');
  });

  it('CBR は bitrate 必須、奇数サイズは拒否', () => {
    const job = consoleJob() as Record<string, any>;
    job.settings.outputGroups[0].outputs[0].videoDescription.width = 641;
    job.settings.outputGroups[0].outputs[0].videoDescription.codecSettings.h264Settings = { rateControlMode: 'CBR' };
    expectBadRequest(job, 'width must be an even number', 'You set Rate control mode to CBR');
  });

  it('存在しない audioSourceName は拒否する', () => {
    const job = consoleJob() as Record<string, any>;
    job.settings.outputGroups[0].outputs[0].audioDescriptions[0].audioSourceName = 'Audio Selector 9';
    expectBadRequest(job, 'does not match any audio selector');
  });
});

describe('FFmpeg 引数の生成', () => {
  const ff = {
    streams: [
      { index: 0, codec_type: 'video' },
      { index: 1, codec_type: 'audio' },
    ],
  };

  it('H.264 VBR + AAC の引数を配列で組み立てる', () => {
    const job = consoleJob() as Record<string, any>;
    job.settings.outputGroups[0].outputs[0].videoDescription.codecSettings.h264Settings = {
      rateControlMode: 'VBR', bitrate: 2000000, maxBitrate: 3000000, codecProfile: 'HIGH', codecLevel: 'LEVEL_4_1',
      framerateControl: 'SPECIFIED', framerateNumerator: 30000, framerateDenominator: 1001,
      gopSize: 60, gopSizeUnits: 'FRAMES', numberBFramesBetweenReferenceFrames: 2,
    };
    const out = validateCreateJob(job).outputs[0];
    const args = buildArgs('/tmp/in', '/tmp/out.mp4', out, resolveStreams(ff, out), 0);
    expect(args).toEqual([
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-protocol_whitelist', 'file', '-i', '/tmp/in',
      '-map', '0:0', '-map', '0:1',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-level:v', '4.1',
      '-b:v', '2000000', '-maxrate', '3000000', '-bufsize', '6000000',
      '-vf', 'scale=1280:-2', '-r', '30000/1001', '-g', '60', '-bf', '2',
      '-c:a', 'aac', '-b:a', '96000', '-ar', '48000', '-ac', '2',
      '-movflags', '+faststart', '-f', 'mp4', '-progress', 'pipe:1', '-nostats', '/tmp/out.mp4',
    ]);
  });

  it('音声のない入力には無音トラックを付ける', () => {
    const out = validateCreateJob(consoleJob()).outputs[0];
    const streams = resolveStreams({ streams: [{ index: 0, codec_type: 'video' }], format: { duration: '2.0' } }, out);
    expect(streams.silence).toBe(2);
    expect(buildArgs('/i', '/o', out, streams, 0).join(' ')).toContain('-f lavfi -t 2 -i anullsrc=r=48000:cl=stereo -map 0:0 -map 1:a');
  });

  it('映像のない入力で映像出力を求めるとエラー 1040', () => {
    const out = validateCreateJob(consoleJob()).outputs[0];
    expect(() => resolveStreams({ streams: [{ index: 0, codec_type: 'audio' }] }, out)).toThrow(expect.objectContaining({ code: 1040 }));
  });

  it('音声トラック指定が音声でなければエラー 1040', () => {
    const job = consoleJob() as Record<string, any>;
    job.settings.inputs[0].audioSelectors['Audio Selector 1'] = { selectorType: 'TRACK', tracks: [1] };
    const out = validateCreateJob(job).outputs[0];
    expect(() => resolveStreams(ff, out)).toThrow(expect.objectContaining({ code: 1040 }));
  });

  it('scalingBehavior: DEFAULT はレターボックス、STRETCH は引き伸ばし', () => {
    expect(scaleFilter(640, 480)).toContain('force_original_aspect_ratio=decrease');
    expect(scaleFilter(640, 480)).toContain('pad=640:480');
    expect(scaleFilter(640, 480, true)).toBe('scale=640:480,setsar=1');
    expect(scaleFilter(undefined, 720)).toBe('scale=-2:720');
    expect(scaleFilter()).toBeUndefined();
  });
});
