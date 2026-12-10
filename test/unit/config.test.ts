import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.ts';

describe('loadConfig', () => {
  it('接続先が無ければ起動させない（本物の AWS に向かわないため）', () => {
    expect(() => loadConfig({})).toThrow(/AWS_ENDPOINT_URL/);
  });

  it('サービス別の指定を AWS_ENDPOINT_URL より優先する', () => {
    const c = loadConfig({ AWS_ENDPOINT_URL: 'http://floci:4566', AWS_ENDPOINT_URL_S3: 'http://s3:9000', EVENTBRIDGE_ENABLED: 'true' });
    expect(c.s3Endpoint).toBe('http://s3:9000');
    expect(c.eventBridgeEndpoint).toBe('http://floci:4566');
  });

  it('http(s) 以外は拒否する', () => {
    expect(() => loadConfig({ AWS_ENDPOINT_URL: 'localhost:4566' })).toThrow(/http/);
  });
});
