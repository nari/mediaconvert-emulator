import fs from 'node:fs/promises';
import { loadConfig } from './config.ts';
import { createS3 } from './s3.ts';
import { buildServer } from './server.ts';

export async function start(config = loadConfig()) {
  // 前回の異常終了で残った一時ファイルを消してから使う
  await fs.rm(config.workDir, { recursive: true, force: true });
  await fs.mkdir(config.workDir, { recursive: true });

  const s3 = createS3(config.region, config.s3ForcePathStyle);
  const { app, jobs } = buildServer(config, s3);

  await app.listen({ port: config.port, host: config.host });

  const stop = async () => {
    app.log.info('shutting down');
    await app.close(); // 新規リクエストの受付を止める
    await jobs.shutdown();
    await fs.rm(config.workDir, { recursive: true, force: true });
  };
  return { app, jobs, stop };
}

if (import.meta.main) {
  const { app, stop } = await start();
  let stopping = false;
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.on(sig, () => {
      if (stopping) return;
      stopping = true;
      stop().then(
        () => process.exit(0),
        (err: unknown) => {
          app.log.error({ err }, 'shutdown failed');
          process.exit(1);
        },
      );
    });
  }
}
