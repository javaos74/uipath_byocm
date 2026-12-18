// 공통 프록시 유틸

import https from 'https';
import type { Request, Response } from 'express';
import { logger } from './logger';
import { ProxyConfig, TransformOptions } from '../types';

/**
 * 대상 서버의 전체 경로를 생성합니다.
 * requestPath에서 "/v1" 접두사를 제거하고 basePath와 결합합니다.
 *
 * 예: basePath="/v1/openai", requestPath="/v1/chat/completions" → "/v1/openai/chat/completions"
 * 예: basePath="/v1", requestPath="/v1/chat/completions" → "/v1/chat/completions"
 */
export function buildTargetPath(basePath: string, requestPath: string): string {
  // requestPath에서 "/v1" 접두사(3글자)를 제거하고 basePath와 결합
  return basePath + requestPath.substring(3);
}

/**
 * 요청 body를 옵션에 따라 변환합니다.
 * - 유효한 JSON이고 overrides에 지정된 키가 존재하면 해당 값으로 덮어씁니다
 * - 비JSON body 또는 빈 Buffer는 원본 그대로 반환
 */
export function transformBody(rawBody: Buffer, options: TransformOptions): Buffer {
  // 빈 body는 그대로 반환
  if (rawBody.length === 0) {
    return rawBody;
  }

  try {
    const json = JSON.parse(rawBody.toString());

    // overrides 배열에 지정된 규칙을 적용
    for (const override of options.overrides) {
      if (override.key in json) {
        if (override.action === 'set') {
          json[override.key] = override.value;
        } else if (override.action === 'remove') {
          delete json[override.key];
        }
      }
    }

    return Buffer.from(JSON.stringify(json));
  } catch {
    // JSON 파싱 실패 시 원본 반환
    return rawBody;
  }
}

// 프록시 응답 콜백 타입
export type ProxyResponseCallback = (statusCode: number, responseBody: string) => void;

/**
 * /v1/models 응답 상세 로깅 활성화 여부 (LOG_MODELS_RESPONSE=true)
 * 요청 시점에 읽으므로 재기동 없이 테스트에서도 바꿀 수 있습니다.
 */
export function isModelsResponseLoggingEnabled(): boolean {
  return process.env.LOG_MODELS_RESPONSE?.toLowerCase() === 'true';
}

/**
 * /v1/models 응답을 콘솔에 출력하는 콜백을 생성합니다.
 * - LOG_MODELS_RESPONSE=true: info 레벨로 상태, 모델 id 목록, 들여쓴 전체 body 출력
 *   (JSON 파싱 실패 시 원본 문자열 출력)
 * - 그 외(기본): 다른 엔드포인트와 같이 상태는 info, body 는 debug 레벨로만 기록
 */
export function createModelsResponseLogger(vendor: string): ProxyResponseCallback {
  return (statusCode, responseBody) => {
    logger.info(`[${vendor}] /v1/models response status: ${statusCode}`);

    if (!isModelsResponseLoggingEnabled()) {
      logger.debug(`[${vendor}] /v1/models response body: ${responseBody}`);
      return;
    }

    try {
      const json = JSON.parse(responseBody);

      // OpenAI 호환 응답은 data 배열에 모델 목록이 담겨 있음
      const ids = Array.isArray(json?.data)
        ? json.data.map((model: { id?: string }) => model?.id).filter(Boolean)
        : [];

      if (ids.length > 0) {
        logger.info(`[${vendor}] /v1/models ids (${ids.length}): ${ids.join(', ')}`);
      }

      logger.info(`[${vendor}] /v1/models body:\n${JSON.stringify(json, null, 2)}`);
    } catch {
      // 비JSON 응답(에러 페이지 등)은 원본 그대로 출력
      logger.info(`[${vendor}] /v1/models body (raw): ${responseBody}`);
    }
  };
}

/**
 * 대상 서버로 HTTPS 프록시 요청을 전송합니다.
 * - host 헤더를 config.hostname으로 교체
 * - content-length를 body 길이로 갱신
 * - 대상 서버 응답을 pipe()로 클라이언트에 스트리밍 전달
 * - 에러 발생 시 502 Bad Gateway 반환 (헤더 미전송 시), 헤더 전송 완료 시 연결 종료
 * - onResponse 콜백이 제공되면 응답 완료 후 상태 코드와 body를 전달
 */
export function proxyRequest(
  config: ProxyConfig,
  req: Request,
  res: Response,
  body: Buffer,
  onResponse?: ProxyResponseCallback
): void {
  // body가 Buffer가 아닌 경우 빈 Buffer로 대체 (GET 요청 등 body 없는 경우)
  const safeBody = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
  const targetPath = buildTargetPath(config.basePath, req.path);

  // 클라이언트 헤더를 복사하고 host와 content-length를 갱신
  const headers = { ...req.headers, host: config.hostname };
  headers['content-length'] = String(safeBody.length);

  const proxyReq = https.request(
    {
      hostname: config.hostname,
      port: config.port,
      path: targetPath,
      method: req.method,
      headers,
    },
    (proxyRes) => {
      // 대상 서버의 상태 코드와 헤더를 클라이언트에 전달
      res.writeHead(proxyRes.statusCode!, proxyRes.headers);

      if (onResponse) {
        // 응답 로깅이 필요한 경우: 데이터를 수집하면서 클라이언트에도 전달
        const chunks: Buffer[] = [];
        proxyRes.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          res.write(chunk);
        });
        proxyRes.on('end', () => {
          res.end();
          const responseBody = Buffer.concat(chunks).toString();
          onResponse(proxyRes.statusCode!, responseBody);
        });
      } else {
        // 응답 로깅 불필요: pipe()로 직접 스트리밍
        proxyRes.pipe(res);
      }
    }
  );

  proxyReq.on('error', (err) => {
    console.error('Proxy error:', err.message);
    if (!res.headersSent) {
      res.writeHead(502);
    }
    res.end('Bad Gateway');
  });

  proxyReq.end(safeBody);
}
