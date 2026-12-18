// FabriX 라우터 - Samsung SDS FabriX LLM Serving API 를 OpenAI v1 형식으로 제공
//
// /fabrix/v1/models           → GET  {FABRIX_ENDPOINT_URL}/v1/models       (응답을 OpenAI 모델 목록으로 변환)
// /fabrix/v1/chat/completions → POST {FABRIX_ENDPOINT_URL}/chat/completions (body.model → x-llm-model-id 헤더)

import { Router } from 'express';
import type { Request, Response } from 'express';
import type { IncomingMessage } from 'http';
import { StringDecoder } from 'string_decoder';
import { logger } from '../utils/logger';
import { createModelsResponseLogger, isModelsResponseLoggingEnabled } from '../utils/proxy';
import { requestUpstream } from '../utils/upstream';
import {
  loadFabrixConfig,
  buildFabrixUrl,
  buildFabrixHeaders,
  toOpenAIModels,
  toFabrixChatRequest,
  fromFabrixChatResponse,
  normalizeUpstreamError,
  fabrixErrorToOpenAI,
  createSseLineRewriter,
  openAIError,
} from '../utils/fabrix';
import type { FabrixConfig, OpenAIError } from '../utils/fabrix';

const router = Router();

const TAG = '[FabriX]';
const DEFAULT_TIMEOUT_MS = 300_000;
const logModelsResponse = createModelsResponseLogger('FabriX');

// 요청 로깅 미들웨어
router.use((req, _res, next) => {
  logger.info(`${TAG} ${req.method} ${req.originalUrl}`);
  if (Buffer.isBuffer(req.body) && req.body.length > 0) {
    logger.debug(`${TAG} request body: ${req.body.toString()}`);
  }
  next();
});

function sendJson(res: Response, status: number, body: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.status(status).type('application/json').send(typeof body === 'string' ? body : JSON.stringify(body));
}

function sendError(res: Response, status: number, err: OpenAIError): void {
  logger.warn(`${TAG} error ${status}: ${err.error.message}`);
  sendJson(res, status, err);
}

// 설정 로드 (요청 시점에 읽어서 환경변수 누락 시에도 서버는 기동되도록 함)
function getConfig(res: Response): FabrixConfig | null {
  try {
    return loadFabrixConfig();
  } catch (e) {
    sendError(res, 500, openAIError((e as Error).message, 'server_error', 'fabrix_config_error'));
    return null;
  }
}

function timeoutMs(): number {
  const v = Number(process.env.FABRIX_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_TIMEOUT_MS;
}

// 업스트림 응답 body 를 모두 읽습니다
function readAll(upstream: IncomingMessage, cb: (body: string) => void): void {
  const chunks: Buffer[] = [];
  upstream.on('data', (c: Buffer) => chunks.push(c));
  upstream.on('end', () => cb(Buffer.concat(chunks).toString('utf8')));
}

// 클라이언트 연결이 끊기면 업스트림 요청도 중단
function abortOnClientClose(res: Response, upstreamReq: { destroy: () => void }): void {
  res.on('close', () => {
    if (!res.writableEnded) {
      logger.info(`${TAG} client closed connection, aborting upstream request`);
      upstreamReq.destroy();
    }
  });
}

function onUpstreamError(res: Response) {
  return (err: Error) => {
    logger.error(`${TAG} upstream error: ${err.message}`);
    const timeout = err.message.includes('timeout');
    sendError(res, timeout ? 504 : 502, openAIError(`FabriX upstream error: ${err.message}`, 'server_error'));
  };
}

// ─────────────────────────────────────────────
// GET /fabrix/v1/models
// ─────────────────────────────────────────────
router.get('/v1/models', (req: Request, res: Response) => {
  const config = getConfig(res);
  if (!config) return;

  const url = buildFabrixUrl(config.endpoint, 'models');
  const headers = buildFabrixHeaders(req.headers, config);

  const upstreamReq = requestUpstream(
    url,
    { method: 'GET', headers, insecure: config.tlsInsecure, timeoutMs: timeoutMs() },
    (upstream) => {
      readAll(upstream, (raw) => {
        const status = upstream.statusCode ?? 502;
        logModelsResponse(status, raw);

        if (status < 200 || status >= 300) {
          sendJson(res, status, normalizeUpstreamError(status, raw));
          return;
        }

        let json: unknown;
        try {
          json = JSON.parse(raw);
        } catch {
          sendError(res, 502, openAIError('FabriX 모델 목록 응답을 JSON 으로 해석할 수 없습니다', 'server_error'));
          return;
        }

        const err = fabrixErrorToOpenAI(json);
        const converted = toOpenAIModels(json);
        if (converted) {
          const summary = `${TAG} models converted: ${converted.data.map((m) => `${m.id}(${m.name ?? '-'})`).join(', ')}`;
          if (isModelsResponseLoggingEnabled()) {
            logger.info(summary);
          } else {
            logger.debug(summary);
          }
          sendJson(res, 200, converted);
        } else if (err) {
          sendError(res, err.status, err.body);
        } else {
          // FabriX 형식이 아니면(이미 OpenAI 형식 등) 원본 전달
          logger.warn(`${TAG} models response is not in FabriX format, passing through`);
          sendJson(res, status, raw);
        }
      });
    },
    onUpstreamError(res)
  );
  abortOnClientClose(res, upstreamReq);
});

// ─────────────────────────────────────────────
// POST /fabrix/v1/chat/completions
// ─────────────────────────────────────────────
router.post('/v1/chat/completions', (req: Request, res: Response) => {
  const config = getConfig(res);
  if (!config) return;

  // 요청 body 파싱
  let openaiBody: Record<string, unknown>;
  try {
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    openaiBody = JSON.parse(raw);
    if (!openaiBody || typeof openaiBody !== 'object' || Array.isArray(openaiBody)) throw new Error();
  } catch {
    sendError(res, 400, openAIError('요청 body 는 JSON 객체여야 합니다'));
    return;
  }

  const headerModelId = req.headers['x-llm-model-id'];
  const converted = toFabrixChatRequest(
    openaiBody,
    config,
    Array.isArray(headerModelId) ? headerModelId[0] : headerModelId
  );
  if (!converted) {
    sendError(res, 400, openAIError('model 값이 필요합니다 (FabriX modelId, /v1/models 의 id)', 'invalid_request_error', 'model_required'));
    return;
  }

  const { modelId, body } = converted;
  const isStream = body.stream === true;
  const url = buildFabrixUrl(config.endpoint, 'chat');
  const headers = buildFabrixHeaders(req.headers, config, modelId);
  const payload = Buffer.from(JSON.stringify(body));

  logger.info(`${TAG} → ${url.toString()} (x-llm-model-id=${modelId}, stream=${isStream})`);
  logger.debug(`${TAG} upstream request body: ${payload.toString()}`);

  const upstreamReq = requestUpstream(
    url,
    { method: 'POST', headers, body: payload, insecure: config.tlsInsecure, timeoutMs: timeoutMs() },
    (upstream) => {
      const status = upstream.statusCode ?? 502;
      const contentType = String(upstream.headers['content-type'] ?? '');

      // 스트리밍 응답: SSE 줄 단위로 model 이름 교체 후 바로 전달
      if (contentType.includes('text/event-stream')) {
        logger.info(`${TAG} response status: ${status} (stream)`);
        res.writeHead(status, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });

        const decoder = new StringDecoder('utf8');  // 멀티바이트(한글) 경계 보호
        const rewriter = createSseLineRewriter(modelId);
        upstream.on('data', (chunk: Buffer) => {
          const out = rewriter.push(decoder.write(chunk));
          if (out) res.write(out);
        });
        upstream.on('end', () => {
          const rest = rewriter.push(decoder.end()) + rewriter.flush();
          if (rest) res.write(rest);
          res.end();
        });
        upstream.on('error', (err) => {
          logger.error(`${TAG} upstream stream error: ${err.message}`);
          res.end();
        });
        return;
      }

      // 비스트리밍 응답 (또는 stream 요청에 대한 JSON 에러 응답)
      readAll(upstream, (raw) => {
        logger.info(`${TAG} response status: ${status}`);
        logger.debug(`${TAG} response body: ${raw}`);
        const out = fromFabrixChatResponse(status, raw, modelId);
        if (out.status !== status) {
          logger.warn(`${TAG} status remapped ${status} → ${out.status}: ${out.body}`);
        }
        sendJson(res, out.status, out.body);
      });
    },
    onUpstreamError(res)
  );
  abortOnClientClose(res, upstreamReq);
});

export { router as fabrixRouter };
