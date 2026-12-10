export type ValidationError = { message: string; dataPath: string[] };

// MediaConvert の例外 shape（AWS SDK は X-Amzn-Errortype ヘッダと body.message で復元する）
export class ApiError extends Error {
  readonly type: string;
  readonly status: number;
  // 設定の検証エラー（body の settingsValidationErrorsJsonBlob になる）
  readonly validation?: ValidationError[];
  constructor(type: string, status: number, message: string, validation?: ValidationError[]) {
    super(message);
    this.type = type;
    this.status = status;
    this.validation = validation;
  }
}

export const badRequest = (msg: string, validation?: ValidationError[]) => new ApiError('BadRequestException', 400, msg, validation);
export const notFound = (msg: string) => new ApiError('NotFoundException', 404, msg);

// ジョブ実行中のエラー。code は MediaConvert の公式エラーコード
// https://docs.aws.amazon.com/mediaconvert/latest/ug/mediaconvert_error_codes.html
export class JobError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export const ErrorCode = {
  FILE_ACCESS: 1010,
  MISSING_VIDEO: 1020,
  MISSING_AUDIO: 1021,
  INVALID_SETTINGS: 1040,
  S3_ACCESS_DENIED: 1401,
  FILE_NOT_FOUND: 1404,
  S3_WRITE: 1517,
  TIMEOUT: 1522,
  UNEXPECTED: 1999,
} as const;
