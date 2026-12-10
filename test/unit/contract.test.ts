import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { GetJobCommand, MediaConvertClient, NotFoundException } from '@aws-sdk/client-mediaconvert';
import { describe, expect, it } from 'vitest';
import { checkContract, checkResponse, ContractError } from '../contract/check.ts';

// 照合ロジック自体のテスト（モデルとの食い違いを見逃さないこと）
const job = { arn: 'arn:aws:mediaconvert:us-east-1:000000000000:jobs/1', id: '1', role: 'r', settings: {}, status: 'SUBMITTED', createdAt: 1700000000 };

describe('checkResponse', () => {
  it('モデルどおりの応答は通す', () => {
    expect(checkResponse('GetJob', 200, undefined, JSON.stringify({ job }))).toEqual([]);
    expect(checkResponse('CancelJob', 202, undefined, '{}')).toEqual([]);
    expect(checkResponse('CancelJob', 202, undefined, '')).toEqual([]);
    expect(checkResponse('Probe', 200, undefined, JSON.stringify({ probeResults: [{ container: { tracks: [
      { index: 1, codec: 'AVC', trackType: 'video', videoProperties: { colorPrimaries: 'EBU_3213_E', transferCharacteristics: 'LOC10_2_5', matrixCoefficients: 'ITU_2100ICtCp', codecMetadata: { fieldOrder: 'TopFieldFirst' } } },
      { index: 2, codec: 'WEBVTT', trackType: 'data', dataProperties: { languageCode: 'jpn' } },
    ] } }] }))).toEqual([]);
  });

  it('キー名・型・enum・必須項目の食い違いを JSON パス付きで返す', () => {
    const { role: _, ...noRole } = job;
    expect(checkResponse('GetJob', 200, undefined, JSON.stringify({ job: { ...noRole, Status: 'SUBMITTED', status: 'DONE', createdAt: '2024-01-01' } }))).toEqual([
      '$.job.status: "DONE" is not one of SUBMITTED, PROGRESSING, COMPLETE, CANCELED, ERROR',
      '$.job.createdAt: expected epoch seconds, got "2024-01-01"',
      '$.job: unknown member "Status"',
      '$.job: missing required member "role"',
    ]);
    expect(checkResponse('GetJob', 200, undefined, JSON.stringify({ job: { ...job, priority: 1.5, userMetadata: null } }))).toEqual([
      '$.job.priority: expected integer, got 1.5',
      '$.job.userMetadata: null (absent members must be omitted)',
    ]);
  });

  it('成功時のステータスコードを確かめる', () => {
    expect(checkResponse('CreateJob', 200, undefined, JSON.stringify({ job }))).toEqual(['status: expected 201, got 200']);
  });

  it('エラーは種別・ステータス・body を確かめる', () => {
    expect(checkResponse('GetJob', 404, 'NotFoundException', '{"message":"x"}')).toEqual([]);
    expect(checkResponse('GetJob', 400, 'NotFoundException', '{"message":"x"}')).toEqual(['status: NotFoundException must be 404, got 400']);
    expect(checkResponse('GetJob', 400, 'ValidationException', '{"message":"x"}')[0]).toMatch(/is not an error of GetJob/);
    expect(checkResponse('GetJob', 400, 'BadRequestException', '{"Message":"x"}')).toEqual(['$: unknown member "Message"']);
  });
});

describe('checkContract', () => {
  it('SDK の呼び出しに組み込まれ、食い違いがあればその呼び出しを失敗させる', async () => {
    const replies = [
      { status: 200, headers: {}, body: { job: { ...job, Status: 'X' } } },
      { status: 200, headers: {}, body: { job } },
      { status: 404, headers: { 'x-amzn-errortype': 'NotFoundException' }, body: { message: 'gone' } },
    ];
    const server = http.createServer((_req, res) => {
      const r = replies.shift()!;
      res.writeHead(r.status, { 'content-type': 'application/json', ...r.headers }).end(JSON.stringify(r.body));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const mc = checkContract(new MediaConvertClient({
        region: 'us-east-1', credentials: { accessKeyId: 'test', secretAccessKey: 'test' }, maxAttempts: 1,
        endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      }));
      await expect(mc.send(new GetJobCommand({ Id: '1' }))).rejects.toThrow(ContractError);
      expect((await mc.send(new GetJobCommand({ Id: '1' }))).Job?.Status).toBe('SUBMITTED');
      await expect(mc.send(new GetJobCommand({ Id: '1' }))).rejects.toThrow(NotFoundException);
    } finally {
      server.close();
    }
  });
});
