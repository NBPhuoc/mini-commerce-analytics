import { randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';

export function identityError(
  status: number,
  code: string,
  message: string,
  fieldErrors?: { field: string; code: string; message: string }[],
): HttpException {
  return new HttpException(
    {
      code,
      message,
      fieldErrors: fieldErrors ?? [],
      correlationId: randomUUID(),
      retryable: status === 429 || status === 503,
    },
    status,
  );
}

export const unauthorized = () =>
  identityError(401, 'UNAUTHENTICATED', 'Phiên đăng nhập không hợp lệ.');

export const unavailable = () =>
  identityError(503, 'UNAVAILABLE', 'Tạm thời không thể xử lý yêu cầu.');

export const conflict = () =>
  identityError(
    409,
    'CONFLICT',
    'Yêu cầu không thể hoàn tất do trạng thái hiện tại.',
  );
export class RateLimitError extends HttpException {
  constructor(readonly retryAfterSeconds: number) {
    super(
      {
        code: 'RATE_LIMITED',
        message: 'Quá nhiều yêu cầu. Vui lòng thử lại sau.',
        fieldErrors: [],
        correlationId: randomUUID(),
        retryable: true,
      },
      429,
    );
  }
}
