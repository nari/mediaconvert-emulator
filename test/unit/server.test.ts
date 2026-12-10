import type { S3Client } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.ts';
import { buildServer } from '../../src/server.ts';

const config = loadConfig({ AWS_ENDPOINT_URL: 'http://localhost:4566', LOG_LEVEL: 'silent' });
const s3 = {} as S3Client;
const servers: ReturnType<typeof buildServer>[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(({ app, jobs }) => jobs.shutdown().then(() => app.close())));
});

describe('JSON body の解析', () => {
  it('application/json の空 body を body 不要の操作で受け付ける', async () => {
    const server = buildServer(config, s3);
    servers.push(server);
    const endpoints = await server.app.inject({ method: 'POST', url: '/2017-08-29/endpoints', headers: { 'content-type': 'application/json' }, payload: '' });
    expect(endpoints.statusCode).toBe(200);
    const cancel = await server.app.inject({ method: 'DELETE', url: '/2017-08-29/jobs/1700000000000-abcdef', headers: { 'content-type': 'application/json' }, payload: '' });
    expect(cancel.statusCode).toBe(404);
  });

  it('不正 JSON とプロトタイプ汚染キーは 400 にする', async () => {
    const server = buildServer(config, s3);
    servers.push(server);
    const invalid = await server.app.inject({ method: 'POST', url: '/2017-08-29/endpoints', headers: { 'content-type': 'application/json' }, payload: '{' });
    expect(invalid.statusCode).toBe(400);
    const poisoned = await server.app.inject({ method: 'POST', url: '/2017-08-29/endpoints', headers: { 'content-type': 'application/json' }, payload: '{"__proto__":{"polluted":true}}' });
    expect(poisoned.statusCode).toBe(400);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
