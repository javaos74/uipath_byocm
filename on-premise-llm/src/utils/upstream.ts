// 임의 URL(http/https)로 요청을 보내는 공통 유틸
// proxyRequest 와 달리 대상 URL·헤더를 호출 측이 완전히 지정하고, 응답 처리도 호출 측에 맡깁니다.

import http from 'http';
import https from 'https';
import type { ClientRequest, IncomingMessage, OutgoingHttpHeaders } from 'http';

export interface UpstreamOptions {
  method: string;
  headers: OutgoingHttpHeaders;
  body?: Buffer;
  insecure?: boolean;     // true 면 TLS 인증서 검증 생략 (사설 인증서용)
  timeoutMs?: number;     // 소켓 유휴 타임아웃
}

/**
 * 대상 URL 로 요청을 보냅니다.
 * - 응답 헤더 수신 시 onResponse, 네트워크 오류/타임아웃 시 onError 를 호출합니다.
 * - onError 는 한 번만 호출됩니다.
 */
export function requestUpstream(
  url: URL,
  opts: UpstreamOptions,
  onResponse: (res: IncomingMessage) => void,
  onError: (err: Error) => void
): ClientRequest {
  const isHttps = url.protocol === 'https:';
  const body = opts.body ?? Buffer.alloc(0);
  const headers: OutgoingHttpHeaders = { ...opts.headers, 'content-length': String(body.length) };

  const requestOptions: https.RequestOptions = {
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port || (isHttps ? 443 : 80),
    path: url.pathname + url.search,
    method: opts.method,
    headers,
  };
  if (isHttps && opts.insecure) {
    requestOptions.rejectUnauthorized = false;
  }

  const req = (isHttps ? https : http).request(requestOptions, onResponse);

  let failed = false;
  const fail = (err: Error) => {
    if (failed) return;
    failed = true;
    onError(err);
  };

  req.on('error', fail);
  if (opts.timeoutMs && opts.timeoutMs > 0) {
    req.setTimeout(opts.timeoutMs, () => {
      fail(new Error(`upstream timeout after ${opts.timeoutMs}ms`));
      req.destroy();
    });
  }

  req.end(body);
  return req;
}
