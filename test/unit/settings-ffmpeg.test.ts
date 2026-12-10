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
      faststart: true,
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

  it('既定値だけを no-op として受け付け、出力を変える値は拒否する', () => {
    const ok = consoleJob() as Record<string, any>;
    ok.settings.inputs[0].videoSelector = {
      padVideo: 'DISABLED', colorSpace: 'FOLLOW', sampleRange: 'FOLLOW', alphaBehavior: 'DISCARD',
      selectorType: 'AUTO', colorSpaceUsage: 'FALLBACK', embeddedTimecodeOverride: 'NONE',
    };
    Object.assign(ok.settings.outputGroups[0].outputs[0].videoDescription, { colorMetadata: 'INSERT', timecodeTrack: 'DISABLED' });
    Object.assign(ok.settings.outputGroups[0].outputs[0].videoDescription.codecSettings.h264Settings, {
      framerateConversionAlgorithm: 'FRAMEFORMER', writeMp4PackagingType: 'AVC1', endOfStreamMarkers: 'INCLUDE',
    });
    expect(validateCreateJob(ok).info).not.toHaveLength(0);

    const bad = consoleJob() as Record<string, any>;
    bad.settings.inputs[0].videoSelector = { padVideo: 'BLACK', pid: 1 };
    Object.assign(bad.settings.outputGroups[0].outputs[0].videoDescription, { colorMetadata: 'IGNORE', timecodeTrack: 'ENABLED' });
    Object.assign(bad.settings.outputGroups[0].outputs[0].videoDescription.codecSettings.h264Settings, {
      framerateConversionAlgorithm: 'MAINTAIN_FRAME_COUNT', writeMp4PackagingType: 'AVC3', endOfStreamMarkers: 'SUPPRESS',
    });
    expectBadRequest(bad, 'padVideo="BLACK"', 'videoSelector.pid is not supported', 'colorMetadata="IGNORE"', 'MAINTAIN_FRAME_COUNT', 'AVC3', 'SUPPRESS');
  });

  it.each([
    ['antiAlias', 'DISABLED'], ['antiAlias', 'ENABLED'], ['dropFrameTimecode', 'DISABLED'], ['dropFrameTimecode', 'ENABLED'],
  ])('%s=%s は効果がないため受け付ける', (key, value) => {
    const job = consoleJob() as Record<string, any>;
    job.settings.outputGroups[0].outputs[0].videoDescription[key] = value;
    expect(validateCreateJob(job).info).toContainEqual(expect.stringContaining(`${key}="${value}"`));
  });

  it('BASELINE profile は CAVLC と B フレーム数の指定が要る', () => {
    const job = consoleJob() as Record<string, any>;
    Object.assign(job.settings.outputGroups[0].outputs[0].videoDescription.codecSettings.h264Settings, {
      codecProfile: 'BASELINE', entropyEncoding: 'CABAC',
    });
    expectBadRequest(job, 'codecProfile=BASELINE requires');
    const h = job.settings.outputGroups[0].outputs[0].videoDescription.codecSettings.h264Settings;
    h.entropyEncoding = 'CAVLC';
    expectBadRequest(job, 'codecProfile=BASELINE requires');
    h.numberBFramesBetweenReferenceFrames = 0;
    expect(validateCreateJob(job).outputs[0].video!.profile).toBe('baseline');
  });

  it('MP4 設定は moovPlacement を実装し、既定値だけを no-op にする', () => {
    const job = consoleJob() as Record<string, any>;
    const mp4 = job.settings.outputGroups[0].outputs[0].containerSettings.mp4Settings;
    Object.assign(mp4, { moovPlacement: 'NORMAL', cslgAtom: 'INCLUDE', cttsVersion: 0, freeSpaceBox: 'EXCLUDE', audioDuration: 'DEFAULT_CODEC_DURATION', c2paManifest: 'EXCLUDE' });
    expect(validateCreateJob(job).outputs[0].faststart).toBe(false);
    job.settings.outputGroups[0].outputs[0].containerSettings.mp4Settings = null;
    expect(validateCreateJob(job).outputs[0].faststart).toBe(true);
    job.settings.outputGroups[0].outputs[0].containerSettings.mp4Settings = { audioDuration: 'MATCH_VIDEO_DURATION', c2paManifest: 'INCLUDE', cttsVersion: 1, freeSpaceBox: 'INCLUDE' };
    expectBadRequest(job, 'MATCH_VIDEO_DURATION', 'c2paManifest="INCLUDE"', 'cttsVersion=1', 'freeSpaceBox="INCLUDE"');
  });

  it('トップレベル値、文字列 map、ASCII token、nameModifier を仕様どおり検証する', () => {
    const ok = consoleJob() as Record<string, any>;
    Object.assign(ok, { priority: -50, statusUpdateInterval: 'SECONDS_10', billingTagsSource: 'QUEUE', simulateReservedQueue: 'ENABLED', tags: { a: 'b' }, clientRequestToken: 'ascii' });
    expect(validateCreateJob(ok).info).toEqual(expect.arrayContaining([
      expect.stringContaining('statusUpdateInterval'), expect.stringContaining('billingTagsSource'),
      expect.stringContaining('simulateReservedQueue'), expect.stringContaining('tags'),
    ]));
    const bad = consoleJob() as Record<string, any>;
    Object.assign(bad, { priority: 1.5, statusUpdateInterval: 'SECONDS_1', billingTagsSource: 'NOPE', simulateReservedQueue: 'NOPE', tags: { a: 1 }, clientRequestToken: '日本語' });
    bad.settings.outputGroups[0].outputs[0].nameModifier = '';
    expectBadRequest(bad, 'priority must be an integer', 'statusUpdateInterval="SECONDS_1"', 'billingTagsSource="NOPE"', 'simulateReservedQueue="NOPE"', 'tags must be a map', 'ASCII', 'nameModifier must not be empty');
  });

  it('H.264 と AAC の数値範囲・離散値・null 必須値を検証する', () => {
    const ok = consoleJob() as Record<string, any>;
    const h = ok.settings.outputGroups[0].outputs[0].videoDescription.codecSettings.h264Settings;
    Object.assign(h, {
      hrdBufferSize: 1152000000, slices: 32, softness: 128, minIInterval: 30, gopClosedCadence: 2147483647,
      hrdBufferInitialFillPercentage: 100, hrdBufferFinalFillPercentage: 0, gopSize: Number.MAX_VALUE,
      framerateControl: 'SPECIFIED', framerateNumerator: 1, framerateDenominator: 2147483647,
    });
    Object.assign(ok.settings.outputGroups[0].outputs[0].videoDescription, { sharpness: 100, fixedAfd: 15 });
    expect(() => validateCreateJob(ok)).not.toThrow();
    const bad = consoleJob() as Record<string, any>;
    const bh = bad.settings.outputGroups[0].outputs[0].videoDescription.codecSettings.h264Settings;
    Object.assign(bh, { rateControlMode: 'CBR', bitrate: null, hrdBufferSize: 1152000001, slices: 0, softness: 129 });
    bad.settings.outputGroups[0].outputs[0].audioDescriptions[0].codecSettings.aacSettings.bitrate = 100000;
    expectBadRequest(bad, 'compatible with CBR', '1152000000', 'slices', 'softness', '100000');
  });

  it('followSource は 1 だけを no-op として受け付ける', () => {
    const job = consoleJob() as Record<string, any>;
    job.settings.followSource = 2;
    expectBadRequest(job, 'followSource=2');
  });

  it('QVBR fine tune は品質値の合計を 1/3 単位に丸める', () => {
    const crf = (fine: number) => {
      const job = consoleJob() as Record<string, any>;
      job.settings.outputGroups[0].outputs[0].videoDescription.codecSettings.h264Settings.qvbrSettings.qvbrQualityLevelFineTune = fine;
      return validateCreateJob(job).outputs[0].video!.crf;
    };
    expect(crf(0.2)).toBe(22.3);
    expect(crf(0.4)).toBe(22.3);
  });

  it('languageCode は仕様の enum だけを受け付け、customLanguageCode は拒否する', () => {
    const ok = consoleJob() as Record<string, any>;
    ok.settings.outputGroups[0].outputs[0].audioDescriptions[0].languageCode = 'JPN';
    expect(validateCreateJob(ok).outputs[0].audio!.languageCode).toBe('jpn');
    const bad = consoleJob() as Record<string, any>;
    Object.assign(bad.settings.outputGroups[0].outputs[0].audioDescriptions[0], { languageCode: 'ZZZ', customLanguageCode: 'jpn' });
    expectBadRequest(bad, 'languageCode="ZZZ" is not a valid LanguageCode', 'customLanguageCode is not supported');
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
      '-vf', 'scale=1280:ceil(round(1280*ih/iw)/2)*2,setsar=1', '-r', '30000/1001', '-g', '60', '-bf', '2',
      '-c:a', 'aac', '-b:a', '96000', '-ar', '48000', '-ac', '2',
      '-movflags', '+faststart', '-f', 'mp4', '-progress', 'pipe:1', '-nostats', '/tmp/out.mp4',
    ]);
  });

  it('entropyEncoding と moovPlacement を FFmpeg 引数に反映する', () => {
    const args = (entropyEncoding: string, moovPlacement?: string) => {
      const job = consoleJob() as Record<string, any>;
      job.settings.outputGroups[0].outputs[0].videoDescription.codecSettings.h264Settings.entropyEncoding = entropyEncoding;
      job.settings.outputGroups[0].outputs[0].containerSettings.mp4Settings = { moovPlacement };
      const out = validateCreateJob(job).outputs[0];
      return buildArgs('/i', '/o', out, resolveStreams(ff, out), 0);
    };
    expect(args('CABAC')).toContain('cabac');
    expect(args('CAVLC')).toContain('cavlc');
    expect(args('CABAC', 'NORMAL')).not.toContain('-movflags');
    expect(args('CABAC', 'PROGRESSIVE_DOWNLOAD')).toContain('+faststart');
  });

  it('音声のない入力には無音トラックを付ける', () => {
    const out = validateCreateJob(consoleJob()).outputs[0];
    const streams = resolveStreams({ streams: [{ index: 0, codec_type: 'video' }], format: { duration: '2.0' } }, out);
    expect(streams.silence).toBe(2);
    expect(buildArgs('/i', '/o', out, streams, 0).join(' ')).toContain('-f lavfi -t 2 -i anullsrc=r=48000:cl=stereo -map 0:0 -map 1:a');
  });

  it('入力言語がない場合だけ languageCode を付け、無音にも付ける', () => {
    const job = consoleJob() as Record<string, any>;
    job.settings.outputGroups[0].outputs[0].audioDescriptions[0].languageCode = 'JPN';
    const out = validateCreateJob(job).outputs[0];
    const args = (language?: string) => {
      const input = { streams: [ff.streams[0], { ...ff.streams[1], tags: language === undefined ? undefined : { language } }] };
      const streams = resolveStreams(input, out);
      return buildArgs('/i', '/o', out, streams, 0);
    };
    expect(args().join(' ')).toContain('-metadata:s:a:0 language=jpn');
    expect(args('und').join(' ')).not.toContain('language=jpn');
    expect(args('eng')).not.toContain('-metadata:s:a:0');
    const silence = resolveStreams({ streams: [ff.streams[0]], format: { duration: '2' } }, out);
    expect(buildArgs('/i', '/o', out, silence, 0).join(' ')).toContain('language=jpn');
  });

  it.each([[1, 2], [2, undefined], [3, 1040], [5, 1040], [6, undefined], [8, 1040]])(
    'CODING_MODE_AUTO は入力 %i ch を %s ch にする（1040 はエラー）',
    (channels, expected) => {
      const job = consoleJob() as Record<string, any>;
      job.settings.outputGroups[0].outputs[0].audioDescriptions[0].codecSettings.aacSettings.codingMode = 'CODING_MODE_AUTO';
      const out = validateCreateJob(job).outputs[0];
      const input = { streams: [ff.streams[0], { ...ff.streams[1], channels }] };
      if (expected === 1040) {
        expect(() => resolveStreams(input, out)).toThrow(expect.objectContaining({ code: 1040 }));
        return;
      }
      const args = buildArgs('/i', '/o', out, resolveStreams(input, out), 0);
      const index = args.indexOf('-ac');
      expect(index < 0 ? undefined : Number(args[index + 1])).toBe(expected);
    },
  );

  it('映像のない入力で映像出力を求めるとエラー 1040', () => {
    const out = validateCreateJob(consoleJob()).outputs[0];
    expect(() => resolveStreams({ streams: [{ index: 0, codec_type: 'audio' }] }, out)).toThrow(expect.objectContaining({ code: 1040 }));
  });

  it('tracks は音声トラックだけを数え、なければエラー 1040', () => {
    const two = { streams: [...ff.streams, { index: 2, codec_type: 'audio' }] };
    const select = (track: number) => {
      const job = consoleJob() as Record<string, any>;
      job.settings.inputs[0].audioSelectors['Audio Selector 1'] = { selectorType: 'TRACK', tracks: [track] };
      return resolveStreams(two, validateCreateJob(job).outputs[0]).audio;
    };
    const job = consoleJob() as Record<string, any>;
    const selector = job.settings.inputs[0].audioSelectors['Audio Selector 1'] = { selectorType: 'TRACK' } as Record<string, unknown>;
    expect(resolveStreams(two, validateCreateJob(job).outputs[0]).audio).toBe(1);
    delete selector.selectorType;
    selector.tracks = [1];
    expectBadRequest(job, 'selectorType is a required property');
    expect(select(1)).toBe(1);
    expect(select(2)).toBe(2);
    expect(() => select(3)).toThrow(expect.objectContaining({ code: 1040 }));
  });

  it.each([
    [undefined, -90, undefined],
    ['DEGREE_0', -90, undefined],
    ['DEGREES_90', undefined, 'transpose=clock'],
    ['DEGREES_180', undefined, 'hflip,vflip'],
    ['DEGREES_270', undefined, 'transpose=cclock'],
    ['AUTO', undefined, undefined],
    ['AUTO', -90, 'transpose=clock'],
    ['AUTO', 90, 'transpose=cclock'],
    ['AUTO', -45, undefined],
  ])('rotate: %s、入力の回転メタデータ %s → %s', (rotate, rotation, filter) => {
    const job = consoleJob() as Record<string, any>;
    job.settings.inputs[0].videoSelector = { rotate };
    const out = validateCreateJob(job).outputs[0];
    const input = { streams: [{ index: 0, codec_type: 'video', side_data_list: rotation === undefined ? [] : [{ rotation }] }, ff.streams[1]] };
    const args = buildArgs('/i', '/o', out, resolveStreams(input, out), 0);
    expect(args[args.indexOf('-vf') + 1]).toBe([filter, 'scale=1280:ceil(round(1280*ih/iw)/2)*2,setsar=1'].filter(Boolean).join(','));
    expect(args.includes('-display_rotation')).toBe(rotation !== undefined);
  });

  it('インターレース入力を自動ではデインターレースしない', () => {
    const out = validateCreateJob(consoleJob()).outputs[0];
    const input = { streams: [{ index: 0, codec_type: 'video', field_order: 'tt' }, ff.streams[1]] };
    expect(buildArgs('/i', '/o', out, resolveStreams(input, out), 0).join(' ')).not.toContain('bwdif');
  });

  it('入力の画素比を引き継ぎ、90 度回すと逆数にする', () => {
    const job = consoleJob() as Record<string, any>;
    const input = { streams: [{ index: 0, codec_type: 'video', sample_aspect_ratio: '8:9' }, ff.streams[1]] };
    const vf = () => {
      const out = validateCreateJob(job).outputs[0];
      const args = buildArgs('/i', '/o', out, resolveStreams(input, out), 0);
      return args[args.indexOf('-vf') + 1];
    };
    expect(vf()).toContain('setsar=8/9');
    job.settings.inputs[0].videoSelector = { rotate: 'DEGREES_90' };
    expect(vf()).toContain('setsar=9/8');
  });

  it('gopSizeUnits は省略時 FRAMES、AUTO との併用と 0 は拒否、SECONDS は GOP の上限も合わせる', () => {
    const args = (h264: object) => {
      const job = consoleJob() as Record<string, any>;
      Object.assign(job.settings.outputGroups[0].outputs[0].videoDescription.codecSettings.h264Settings, h264);
      const plan = validateCreateJob(job);
      const input = { streams: [{ index: 0, codec_type: 'video', r_frame_rate: '30000/1001' }, ff.streams[1]] };
      return { plan, args: buildArgs('/i', '/o', plan.outputs[0], resolveStreams(input, plan.outputs[0]), 0) };
    };
    expect(args({}).args).not.toContain('-g');
    expect(args({ gopSize: 30 }).args.join(' ')).toContain('-g 30');
    expect(() => args({ gopSize: 2, gopSizeUnits: 'AUTO' })).toThrow('set GopSizeUnits to AUTO');
    expect(() => args({ gopSize: 0 })).toThrow('Should be greater than 0');
    const seconds = args({ gopSize: 10, gopSizeUnits: 'SECONDS' }).plan.outputs[0];
    expect(buildArgs('/i', '/o', seconds, resolveStreams(ff, seconds), 0).join(' ')).toContain('-g 2147483647');
    expect(args({ gopSize: 20, gopSizeUnits: 'SECONDS' }).args.join(' ')).toContain('-force_key_frames expr:gte(t,n_forced*20) -g 600');
    expect(args({ gopSize: 2, gopSizeUnits: 'SECONDS', framerateControl: 'SPECIFIED', framerateNumerator: 60, framerateDenominator: 1 }).args.join(' ')).toContain('-g 120');
    expect(args({ gopSize: 0.1, gopSizeUnits: 'FRAMES' }).args.join(' ')).toContain('-g 1');
    expect(args({ gopSize: Number.MAX_VALUE, gopSizeUnits: 'FRAMES' }).args.join(' ')).toContain('-g 2147483647');
    expect(args({ gopSize: 0.001, gopSizeUnits: 'SECONDS' }).args.join(' ')).toContain('-g 1');
    expect(args({ gopSize: Number.MAX_VALUE, gopSizeUnits: 'SECONDS' }).args.join(' ')).toContain('-g 2147483647');
  });

  it('scalingBehavior: DEFAULT はレターボックス、STRETCH は引き伸ばし', () => {
    expect(scaleFilter(640, 480)).toContain('force_original_aspect_ratio=decrease');
    expect(scaleFilter(640, 480)).toContain('pad=640:480');
    expect(scaleFilter(640, 480, true)).toBe('scale=640:480,setsar=1');
    expect(scaleFilter(undefined, 720)).toBe('scale=ceil(round(720*iw/ih)/2)*2:720,setsar=1');
    expect(scaleFilter()).toBeUndefined();
  });
});
