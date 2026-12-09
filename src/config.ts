import os from 'node:os';
import path from 'node:path';

export type Config = ReturnType<typeof loadConfig>;

// 環境変数から設定を読む。不正値は起動時に落として気付けるようにする
export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const int = (key: string, def: number, min = 0): number => {
    const raw = env[key];
    if (raw === undefined || raw === '') return def;
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < min) throw new Error(`${key} must be an integer >= ${min} (got "${raw}")`);
    return n;
  };
  const bool = (key: string, def: boolean): boolean => {
    const raw = env[key]?.toLowerCase();
    if (raw === undefined || raw === '') return def;
    if (['true', '1', 'yes'].includes(raw)) return true;
    if (['false', '0', 'no'].includes(raw)) return false;
    throw new Error(`${key} must be true or false (got "${env[key]}")`);
  };

  // ローカル用のダミー認証情報。AWS SDK は環境変数から読むため env に補う
  env.AWS_ACCESS_KEY_ID ||= 'test';
  env.AWS_SECRET_ACCESS_KEY ||= 'test';

  return {
    port: int('PORT', 8080),
    host: env.HOST || '0.0.0.0',
    logLevel: env.LOG_LEVEL || 'info',
    region: env.AWS_REGION || env.AWS_DEFAULT_REGION || 'us-east-1',
    accountId: env.ACCOUNT_ID || '000000000000',
    s3ForcePathStyle: bool('S3_FORCE_PATH_STYLE', true),
    maxConcurrentJobs: int('MAX_CONCURRENT_JOBS', 2, 1),
    jobTimeoutSeconds: int('JOB_TIMEOUT_SECONDS', 600, 1),
    eventBridgeEnabled: bool('EVENTBRIDGE_ENABLED', false),
    eventBusName: env.EVENTBRIDGE_BUS_NAME || 'default',
    maxInputFileSizeBytes: int('MAX_INPUT_FILE_SIZE_BYTES', 2 * 1024 ** 3, 1),
    ffmpegThreads: int('FFMPEG_THREADS', 0),
    // 起動・終了時に丸ごと削除するため、必ず専用サブディレクトリにする
    workDir: path.join(env.WORK_DIR || os.tmpdir(), 'mediaconvert-emulator'),
  };
}
