// エミュレータの生の HTTP 応答を、AWS 公式の Smithy モデル（model.json）と照合する。
// SDK は未知のキーや欠けたキーを黙って通すため、キー名・型・enum・必須項目・ステータス・エラー種別をここで確かめる
import fs from 'node:fs';
import { Readable } from 'node:stream';
import type { MediaConvertClient } from '@aws-sdk/client-mediaconvert';

type Traits = {
  jsonName?: string; required?: object; enumValue?: string; httpError?: number; timestampFormat?: string;
  range?: { min?: number; max?: number }; length?: { min?: number; max?: number }; pattern?: string;
};
type Ref = { target: string; traits?: Traits };
type Shape = { type: string; members?: Record<string, Ref>; member?: Ref; key?: Ref; value?: Ref; traits?: Traits };
type Operation = { method: string; uri: string; code: number; output: string; errors: string[] };

const model = JSON.parse(fs.readFileSync(new URL('./model.json', import.meta.url), 'utf8')) as {
  operations: Record<string, Operation>;
  shapes: Record<string, Shape>;
};

const UNMODELED_ERROR_MEMBERS = new Set(['errorType', 'httpStatus', 'accountId', 'requestId', 'operation', 'settingsValidationErrorsJsonBlob']);

// 応答 1 件を照合し、モデルとの食い違いを JSON パス付きで返す（空なら一致）
export function checkResponse(op: string, status: number, errorType: string | undefined, body: string): string[] {
  const o = model.operations[op];
  if (!o) return [`${op}: not in the model`];
  const problems: string[] = [];
  let json: unknown = {};
  if (body.trim() !== '') {
    try {
      json = JSON.parse(body);
    } catch {
      return [`body is not JSON: ${body.slice(0, 100)}`];
    }
  }

  if (status < 300) {
    if (status !== o.code) problems.push(`status: expected ${o.code}, got ${status}`);
    validate(json, o.output, undefined, '$', problems);
    return problems;
  }
  // restJson1 のエラー種別は X-Amzn-Errortype ヘッダ（":" 以降は付加情報）
  const type = errorType?.split(':')[0];
  if (!type || !o.errors.includes(type)) {
    problems.push(`X-Amzn-Errortype: "${errorType}" is not an error of ${op} (${o.errors.join(', ')})`);
    return problems;
  }
  const code = model.shapes[type].traits?.httpError;
  if (status !== code) problems.push(`status: ${type} must be ${code}, got ${status}`);
  // 実機のエラー body にはモデルにない項目がある（docs/design.md 6.2）
  if (json && typeof json === 'object') json = Object.fromEntries(Object.entries(json).filter(([k]) => !UNMODELED_ERROR_MEMBERS.has(k)));
  validate(json, type, undefined, '$', problems);
  return problems;
}

function validate(value: unknown, id: string, memberTraits: Traits | undefined, path: string, problems: string[]) {
  const shape = model.shapes[id];
  const t: Traits = { ...shape.traits, ...memberTraits };
  const fail = (msg: string) => problems.push(`${path}: ${msg}`);
  if (value === null) return fail('null (absent members must be omitted)');

  const bounds = (n: number, b: { min?: number; max?: number } | undefined, what: string) => {
    if (b?.min !== undefined && n < b.min) fail(`${what} ${n} < min ${b.min}`);
    if (b?.max !== undefined && n > b.max) fail(`${what} ${n} > max ${b.max}`);
  };
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

  switch (shape.type) {
    case 'structure': {
      if (!isObject(value)) return fail(`expected object, got ${JSON.stringify(value)}`);
      const byJson = new Map(Object.entries(shape.members ?? {}).map(([name, m]) => [m.traits?.jsonName ?? name, m]));
      for (const [key, v] of Object.entries(value)) {
        const m = byJson.get(key);
        if (!m) fail(`unknown member "${key}"`);
        else validate(v, m.target, m.traits, `${path}.${key}`, problems);
      }
      for (const [key, m] of byJson) if (m.traits?.required && !(key in value)) fail(`missing required member "${key}"`);
      return;
    }
    case 'list':
      if (!Array.isArray(value)) return fail(`expected array, got ${JSON.stringify(value)}`);
      bounds(value.length, t.length, 'length');
      value.forEach((v, i) => validate(v, shape.member!.target, shape.member!.traits, `${path}[${i}]`, problems));
      return;
    case 'map':
      if (!isObject(value)) return fail(`expected object, got ${JSON.stringify(value)}`);
      bounds(Object.keys(value).length, t.length, 'size');
      for (const [k, v] of Object.entries(value)) {
        validate(k, shape.key!.target, shape.key!.traits, `${path}{key ${k}}`, problems);
        validate(v, shape.value!.target, shape.value!.traits, `${path}.${k}`, problems);
      }
      return;
    case 'enum': {
      const allowed = Object.entries(shape.members ?? {}).map(([name, m]) => m.traits?.enumValue ?? name);
      if (typeof value !== 'string' || !allowed.includes(value)) fail(`${JSON.stringify(value)} is not one of ${allowed.join(', ')}`);
      return;
    }
    case 'string':
      if (typeof value !== 'string') return fail(`expected string, got ${JSON.stringify(value)}`);
      bounds(value.length, t.length, 'length');
      if (t.pattern && !new RegExp(t.pattern).test(value)) fail(`${JSON.stringify(value)} does not match ${t.pattern}`);
      return;
    case 'integer':
    case 'long':
      if (!Number.isInteger(value)) return fail(`expected integer, got ${JSON.stringify(value)}`);
      bounds(value as number, t.range, 'value');
      return;
    case 'double':
    case 'float':
      if (typeof value !== 'number') return fail(`expected number, got ${JSON.stringify(value)}`);
      bounds(value, t.range, 'value');
      return;
    case 'boolean':
      if (typeof value !== 'boolean') fail(`expected boolean, got ${JSON.stringify(value)}`);
      return;
    case 'timestamp':
      // このモデルのタイムスタンプはすべて epoch-seconds（数値）
      if (t.timestampFormat !== 'epoch-seconds') return fail(`unsupported timestampFormat ${t.timestampFormat}`);
      if (typeof value !== 'number') fail(`expected epoch seconds, got ${JSON.stringify(value)}`);
      return;
    default:
      fail(`shape type "${shape.type}" is not supported by the checker`);
  }
}

export class ContractError extends Error {}

// SDK の DeserializeMiddleware の形（型だけのために間接依存の @smithy/types を import しない）
type Middleware = (
  next: (args: unknown) => Promise<{ response: unknown }>,
  context: { commandName?: string },
) => (args: unknown) => Promise<{ response: unknown }>;

export type RawResponse = { op: string; status: number; errorType?: string; body: string };

// SDK が解釈する前の生の応答を、クライアントの全呼び出しについて onResponse に渡す。onResponse が投げるとその呼び出しが失敗する
export function onRawResponse(client: MediaConvertClient, onResponse: (raw: RawResponse) => void) {
  const middleware: Middleware = (next, context) => async (args) => {
    const result = await next(args);
    const res = result.response as { statusCode: number; headers: Record<string, string>; body: Readable };
    const chunks: Buffer[] = [];
    for await (const c of res.body) chunks.push(Buffer.from(c));
    const body = Buffer.concat(chunks);
    res.body = Readable.from([body]); // 読み切ったので SDK のデシリアライザ用に戻す
    onResponse({
      op: context.commandName!.replace(/Command$/, ''),
      status: res.statusCode,
      errorType: Object.entries(res.headers).find(([k]) => k.toLowerCase() === 'x-amzn-errortype')?.[1],
      body: body.toString('utf8'),
    });
    return result;
  };
  // デシリアライザの内側に入れる
  client.middlewareStack.addRelativeTo(middleware as never, { relation: 'after', toMiddleware: 'deserializerMiddleware' });
  return client;
}

// クライアントの全応答をモデルと照合する。食い違いがあれば、その呼び出しを ContractError で失敗させる
export const checkContract = (client: MediaConvertClient) =>
  onRawResponse(client, ({ op, status, errorType, body }) => {
    const problems = checkResponse(op, status, errorType, body);
    if (problems.length) throw new ContractError(`${op} response does not match the AWS model:\n  ${problems.join('\n  ')}`);
  });
