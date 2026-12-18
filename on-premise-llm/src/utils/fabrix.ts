// FabriX (Samsung SDS) LLM Serving API ↔ OpenAI v1 변환 유틸
//
// FabriX 특징 (5. LLM Serving APIs 가이드 기준)
// - 모델 목록: GET  {ENDPOINT}/v1/models      → OpenAI 형식이 아님 (modelId, modelGuid, name[] ...)
// - 채팅:      POST {ENDPOINT}/chat/completions (경로에 /v1 없음)
// - 인증 헤더: x-fabrix-client, x-openapi-token (+ 선택 x-generative-ai-user-email)
// - 모델 지정: body.model 이 아니라 x-llm-model-id 헤더로 지정
// - 에러:      자체 응답 코드(R2xxxx/R4xxxx/R5xxxx), 일부는 HTTP 200 으로 반환
//
// 이 파일은 네트워크 I/O 없이 순수 변환 함수만 담아 테스트하기 쉽게 유지합니다.

import type { IncomingHttpHeaders } from 'http';

// ─────────────────────────────────────────────
// 설정
// ─────────────────────────────────────────────

export interface FabrixConfig {
  endpoint: URL;                          // 발급받은 Endpoint URL (예: https://host/openapi/llm)
  clientKey?: string;                     // x-fabrix-client
  openapiToken?: string;                  // x-openapi-token (예: "Bearer eyJ...")
  userEmail?: string;                     // x-generative-ai-user-email
  modelNameMap: Record<string, string>;   // modelId → body.model 에 넣을 서빙 모델명
  defaultModelName: string;               // 매핑이 없을 때 body.model 값 ('' 이면 body.model 제거)
  removeParams: string[];                 // 요청 body 에서 제거할 파라미터
  tlsInsecure: boolean;                   // 사설 인증서 허용 여부
}

// 서빙 API 예제의 기본 모델명
export const DEFAULT_SERVING_MODEL_NAME = '/mnt/models';

/**
 * 환경변수에서 FabriX 설정을 읽습니다.
 * FABRIX_ENDPOINT_URL 이 없거나 잘못되면 에러를 던집니다.
 */
export function loadFabrixConfig(env: NodeJS.ProcessEnv = process.env): FabrixConfig {
  const rawEndpoint = env.FABRIX_ENDPOINT_URL?.trim();
  if (!rawEndpoint) {
    throw new Error('FABRIX_ENDPOINT_URL 환경변수가 설정되지 않았습니다');
  }

  let endpoint: URL;
  try {
    endpoint = new URL(rawEndpoint);
  } catch {
    throw new Error(`FABRIX_ENDPOINT_URL 형식이 올바르지 않습니다: ${rawEndpoint}`);
  }

  let modelNameMap: Record<string, string> = {};
  if (env.FABRIX_MODEL_NAME_MAP?.trim()) {
    try {
      modelNameMap = JSON.parse(env.FABRIX_MODEL_NAME_MAP);
    } catch {
      throw new Error('FABRIX_MODEL_NAME_MAP 은 JSON 객체여야 합니다 (예: {"312":"/mnt/models"})');
    }
  }

  return {
    endpoint,
    clientKey: env.FABRIX_CLIENT_KEY || undefined,
    openapiToken: env.FABRIX_OPENAPI_TOKEN || undefined,
    userEmail: env.FABRIX_USER_EMAIL || undefined,
    modelNameMap,
    // 미설정 시 기본값, 빈 문자열로 명시하면 body.model 제거
    defaultModelName: env.FABRIX_DEFAULT_MODEL_NAME ?? DEFAULT_SERVING_MODEL_NAME,
    removeParams: (env.FABRIX_REMOVE_PARAMS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    tlsInsecure: env.FABRIX_TLS_INSECURE === 'true',
  };
}

// FabriX OpenAPI 접두 경로 (발급 Endpoint 뒤에 붙음)
export const FABRIX_PREFIX_PATH = '/openapi/llm';

/**
 * 발급 Endpoint 경로를 `.../openapi/llm` 기준 경로로 정규화합니다.
 * 발급받은 URL만 넣거나, /openapi/llm·/v1·/v1/models·/chat/completions 까지 붙여 넣어도 동작하게 합니다.
 *
 * 예: "/sds/trial/api-llm"                    → "/sds/trial/api-llm/openapi/llm"
 *     "/sds/trial/api-llm/openapi/llm/v1/models" → "/sds/trial/api-llm/openapi/llm"
 */
export function normalizeFabrixBasePath(pathname: string): string {
  const suffixes = ['/chat/completions', '/models', '/v1', '/'];
  let path = pathname;
  let changed = true;
  while (changed) {
    changed = false;
    for (const s of suffixes) {
      if (path.toLowerCase().endsWith(s)) {
        path = path.slice(0, -s.length);
        changed = true;
      }
    }
  }
  if (!path.toLowerCase().endsWith(FABRIX_PREFIX_PATH)) {
    path += FABRIX_PREFIX_PATH;
  }
  return path;
}

/**
 * Endpoint URL 기준 대상 URL을 만듭니다.
 * - models: {ENDPOINT}/openapi/llm/v1/models
 * - chat:   {ENDPOINT}/openapi/llm/chat/completions
 */
export function buildFabrixUrl(endpoint: URL, kind: 'models' | 'chat'): URL {
  const base = normalizeFabrixBasePath(endpoint.pathname);
  const suffix = kind === 'models' ? '/v1/models' : '/chat/completions';
  const url = new URL(endpoint.toString());
  url.pathname = base + suffix;
  return url;
}

/**
 * x-openapi-token 값에 `Bearer ` 접두사가 없으면 붙입니다.
 */
export function withBearer(token: string): string {
  const t = token.trim();
  return /^Bearer\s+/i.test(t) ? t : `Bearer ${t}`;
}

// ─────────────────────────────────────────────
// 요청 헤더
// ─────────────────────────────────────────────

function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const v = headers[name];
  return Array.isArray(v) ? v[0] : v;
}

/**
 * FabriX 로 보낼 헤더를 만듭니다. 클라이언트 헤더는 필요한 것만 골라 전달합니다.
 * 우선순위: 클라이언트가 보낸 x-* 헤더 > 환경변수 > (토큰 한정) Authorization 헤더
 * Authorization 이 "Bearer EMPTY" 처럼 비어 있는 값이면 무시합니다.
 */
export function buildFabrixHeaders(
  clientHeaders: IncomingHttpHeaders,
  config: FabrixConfig,
  modelId?: string
): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };

  const accept = headerValue(clientHeaders, 'accept');
  if (accept) headers['accept'] = accept;

  const clientKey = headerValue(clientHeaders, 'x-fabrix-client') || config.clientKey;
  if (clientKey) headers['x-fabrix-client'] = clientKey;

  let token = headerValue(clientHeaders, 'x-openapi-token') || config.openapiToken;
  if (!token) {
    const auth = headerValue(clientHeaders, 'authorization');
    const key = auth?.replace(/^Bearer\s+/i, '').trim();
    if (auth && key && key.toUpperCase() !== 'EMPTY') {
      token = auth;
    }
  }
  if (token) headers['x-openapi-token'] = withBearer(token);

  const email = headerValue(clientHeaders, 'x-generative-ai-user-email') || config.userEmail;
  if (email) headers['x-generative-ai-user-email'] = email;

  if (modelId) headers['x-llm-model-id'] = modelId;

  return headers;
}

// ─────────────────────────────────────────────
// 모델 목록 변환
// ─────────────────────────────────────────────

export interface OpenAIModel {
  id: string;
  object: 'model';
  created: number;
  owned_by: string;
  name?: string;          // 확장 필드: 사람이 읽을 수 있는 모델명
  description?: string;   // 확장 필드
}

type LocalizedText = { languageCode?: string; content?: string };

// [{languageCode, content}] 에서 선호 언어(ko → en → 첫 번째) 텍스트를 고릅니다
function pickLocalized(value: unknown, legacy?: unknown): string | undefined {
  if (Array.isArray(value) && value.length > 0) {
    const list = value as LocalizedText[];
    const found =
      list.find((v) => v?.languageCode === 'ko') ??
      list.find((v) => v?.languageCode === 'en') ??
      list[0];
    if (found?.content) return found.content;
  }
  if (typeof value === 'string' && value) return value;
  if (typeof legacy === 'string' && legacy) return legacy;
  return undefined;
}

function looksLikeFabrixModel(item: unknown): boolean {
  return !!item && typeof item === 'object' && ('modelId' in item || 'modelGuid' in item);
}

/**
 * 응답에서 FabriX 모델 배열을 찾습니다.
 * 최상위 배열, 또는 data/models/result/content/items/list 키 아래 배열(한 단계 중첩 포함)을 지원합니다.
 */
export function extractFabrixModelList(json: unknown): Record<string, unknown>[] | null {
  const keys = ['data', 'models', 'result', 'content', 'items', 'list', 'body'];

  const visit = (node: unknown, depth: number): Record<string, unknown>[] | null => {
    if (Array.isArray(node)) {
      return node.some(looksLikeFabrixModel) ? (node as Record<string, unknown>[]) : null;
    }
    if (node && typeof node === 'object' && depth < 2) {
      for (const key of keys) {
        const found = visit((node as Record<string, unknown>)[key], depth + 1);
        if (found) return found;
      }
    }
    return null;
  };

  return visit(json, 0);
}

/**
 * FabriX 모델 목록 응답을 OpenAI /v1/models 응답 형식으로 변환합니다.
 * id 는 x-llm-model-id 헤더에 그대로 쓸 수 있도록 modelId 를 사용합니다.
 * FabriX 형식을 찾지 못하면 null 을 반환합니다 (호출 측에서 원본 전달 여부 결정).
 */
export function toOpenAIModels(json: unknown): { object: 'list'; data: OpenAIModel[] } | null {
  const list = extractFabrixModelList(json);
  if (!list) return null;

  const data: OpenAIModel[] = [];
  for (const item of list) {
    const id = item.modelId ?? item.modelGuid;
    if (id === undefined || id === null || id === '') continue;

    const model: OpenAIModel = {
      id: String(id),
      object: 'model',
      created: 0,
      owned_by: 'fabrix',
    };

    const labels = item.modelLabel as Record<string, unknown> | undefined;
    const descs = item.modelDescription as Record<string, unknown> | undefined;
    const name = pickLocalized(item.name, item.modelName ?? labels?.ko ?? labels?.en);
    const description = pickLocalized(item.description, descs?.ko ?? descs?.en);
    if (name) model.name = name;
    if (description) model.description = description;

    data.push(model);
  }

  return { object: 'list', data };
}

// ─────────────────────────────────────────────
// 채팅 요청 변환
// ─────────────────────────────────────────────

export interface FabrixChatRequest {
  modelId: string;                  // x-llm-model-id 헤더 값
  body: Record<string, unknown>;    // FabriX 로 보낼 body
}

/**
 * OpenAI chat/completions 요청을 FabriX 요청으로 변환합니다.
 * - body.model(OpenAI 모델 id) → x-llm-model-id 헤더 값, body.model 은 서빙 모델명으로 교체
 * - max_tokens → max_completion_tokens (max_tokens 는 deprecated)
 * - top_p 는 (0, 1) 범위만 허용 → 범위를 벗어나면 제거 (서버 기본값 사용)
 * - removeParams 에 지정된 파라미터 제거
 *
 * fallbackModelId: body.model 이 없을 때 사용할 값 (클라이언트가 x-llm-model-id 헤더를 직접 보낸 경우)
 */
export function toFabrixChatRequest(
  openaiBody: Record<string, unknown>,
  config: Pick<FabrixConfig, 'modelNameMap' | 'defaultModelName' | 'removeParams'>,
  fallbackModelId?: string
): FabrixChatRequest | null {
  const body: Record<string, unknown> = { ...openaiBody };

  const requested = typeof body.model === 'string' && body.model ? body.model : fallbackModelId;
  if (!requested) return null;

  // 서빙 모델명 결정
  const servingName = config.modelNameMap[requested] ?? config.defaultModelName;
  if (servingName) {
    body.model = servingName;
  } else {
    delete body.model;
  }

  // max_tokens → max_completion_tokens
  if ('max_tokens' in body) {
    if (body.max_completion_tokens === undefined && body.max_tokens !== null) {
      body.max_completion_tokens = body.max_tokens;
    }
    delete body.max_tokens;
  }

  // top_p 는 0 < top_p < 1 만 허용
  if (typeof body.top_p === 'number' && (body.top_p <= 0 || body.top_p >= 1)) {
    delete body.top_p;
  }

  // stream 이 아닌데 stream_options 가 있으면 제거 (가이드: stream=true 일 때만 설정)
  if (body.stream !== true && 'stream_options' in body) {
    delete body.stream_options;
  }

  for (const key of config.removeParams) {
    delete body[key];
  }

  return { modelId: requested, body };
}

// ─────────────────────────────────────────────
// 에러 변환
// ─────────────────────────────────────────────

export interface OpenAIError {
  error: {
    message: string;
    type: string;
    param: string | null;
    code: string | null;
  };
}

export function openAIError(
  message: string,
  type = 'invalid_request_error',
  code: string | null = null
): OpenAIError {
  return { error: { message, type, param: null, code } };
}

const R_CODE = /^R\d{5}$/;
const CODE_KEYS = ['responseCode', 'resultCode', 'code', 'errorCode', 'status'];
const MESSAGE_KEYS = ['responseMessage', 'resultMessage', 'message', 'errorMessage', 'reason', 'msg', 'detail'];

/**
 * FabriX 응답 코드(R*****)를 찾습니다. 최상위 또는 한 단계 중첩 객체를 탐색합니다.
 */
export function findFabrixCode(json: unknown): { code: string; message?: string } | null {
  const visit = (node: unknown, depth: number): { code: string; message?: string } | null => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
    const obj = node as Record<string, unknown>;

    for (const key of CODE_KEYS) {
      const v = obj[key];
      if (typeof v === 'string' && R_CODE.test(v)) {
        const msgKey = MESSAGE_KEYS.find((k) => typeof obj[k] === 'string' && obj[k]);
        return { code: v, message: msgKey ? (obj[msgKey] as string) : undefined };
      }
    }

    if (depth < 1) {
      for (const v of Object.values(obj)) {
        const found = visit(v, depth + 1);
        if (found) return found;
      }
    }
    return null;
  };

  return visit(json, 0);
}

// 가이드의 공통 Response Code 설명 (메시지가 없을 때 사용)
const R_CODE_REASONS: Record<string, string> = {
  R20001: 'need more parameters for api call',
  R20002: 'only support single-step task',
  R20003: 'error occurred during api call',
  R20004: 'api request timeout',
  R20005: 'exceeded token limit for generating response',
  R20006: 'only resource uri is provided by cognitive search',
  R20007: 'skipped answer generation',
  R20009: 'invalid RAG answer',
  R40000: 'client error',
  R40001: 'request parameter validation error',
  R40002: 'unsupported model error',
  R40003: 'invalid plugin or api specification',
  R40004: 'exceeded token limit for request completion',
  R40005: 'health check api error',
  R40006: 'plug-in id not found',
  R40007: 'search engine not used',
  R40008: 'blocked by security filter',
  R40009: 'request timeout',
  R40010: 'too many LLM request',
  R40011: 'LLM request timeout',
  R40051: 'contents not found',
  R40052: 'contents validation error',
  R40053: 'llm_model is not exist or no authorization',
  R40054: 'contents or system_prompt is filtered by FilterServer',
  R40055: 'no authorization of catalog',
  R50000: 'internal server error',
  R50001: 'api specification parsing error',
  R50002: 'security filter service error',
  R50003: 'cognitive search service error',
  R50004: 'LLM request error',
  R50005: 'LLM response parsing error',
  R50006: 'Invalid result of cognitive search',
};

/**
 * FabriX 응답 코드를 OpenAI 호환 HTTP 상태와 에러 타입으로 매핑합니다.
 */
export function mapFabrixCode(code: string): { status: number; type: string } {
  switch (code) {
    case 'R20001':
    case 'R40001':
    case 'R40004':
    case 'R40052':
      return { status: 400, type: 'invalid_request_error' };
    case 'R40002':
    case 'R40053':
    case 'R40006':
    case 'R40051':
      return { status: 404, type: 'invalid_request_error' };
    case 'R40055':
      return { status: 403, type: 'permission_error' };
    case 'R40008':
    case 'R40054':
      return { status: 400, type: 'content_filter' };
    case 'R40010':
      return { status: 429, type: 'rate_limit_error' };
    case 'R20004':
    case 'R40009':
    case 'R40011':
      return { status: 504, type: 'timeout_error' };
  }
  if (code.startsWith('R4')) return { status: 400, type: 'invalid_request_error' };
  if (code.startsWith('R5')) return { status: 500, type: 'server_error' };
  // R2xxxx (R20000 제외): HTTP 200 이지만 실제로는 처리 실패
  return { status: 502, type: 'server_error' };
}

/**
 * JSON 객체가 FabriX 에러면 OpenAI 에러로 변환합니다. 정상(R20000 또는 코드 없음)이면 null.
 */
export function fabrixErrorToOpenAI(json: unknown): { status: number; body: OpenAIError } | null {
  const found = findFabrixCode(json);
  if (!found || found.code === 'R20000') return null;

  const { status, type } = mapFabrixCode(found.code);
  const message = found.message || R_CODE_REASONS[found.code] || 'FabriX API error';
  return { status, body: openAIError(`[${found.code}] ${message}`, type, found.code) };
}

/**
 * HTTP 상태 코드에 맞는 OpenAI 에러 타입
 */
export function errorTypeForStatus(status: number): string {
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 429) return 'rate_limit_error';
  if (status >= 500) return 'server_error';
  return 'invalid_request_error';
}

/**
 * FabriX 게이트웨이 계층별 에러에 대한 설정 안내 문구.
 * (WSO2 게이트웨이 → OIDC → litellm 프록시 → vLLM 구조에서 관측된 에러 기준)
 */
export function fabrixErrorHint(status: number, code: string | null, message: string): string | undefined {
  const m = message.toLowerCase();
  if (code === '900901' || m.includes('invalid credentials')) {
    return 'x-openapi-token(FABRIX_OPENAPI_TOKEN) 값과 만료 여부를 확인하세요';
  }
  if (code?.startsWith('OIDC')) {
    return 'x-fabrix-client(FABRIX_CLIENT_KEY) 값이 잘못되었거나 만료되었습니다';
  }
  if (m.includes('invalid proxy server token') || m.includes('could not be resolved from the provided model headers')) {
    return 'x-llm-model-id 가 없거나 잘못되었습니다. model 값을 /v1/models 의 id(modelId)로 지정하세요';
  }
  if (code === '900804' || status === 429) {
    return 'FabriX 호출 한도를 초과했습니다';
  }
  if (status === 405 || m.includes('method not allowed')) {
    return 'API 경로 오류입니다. FABRIX_ENDPOINT_URL 에는 발급받은 Endpoint URL 을 넣으세요';
  }
  return undefined;
}

function withHint(status: number, code: string | null, message: string): string {
  const hint = fabrixErrorHint(status, code, message);
  return hint ? `${message} (${hint})` : message;
}

/**
 * 업스트림 오류 응답(비 2xx)을 OpenAI 에러 형식으로 정규화합니다.
 * 지원 형식:
 * - litellm/OpenAI: {"error":{"message",...}}             → 형식 유지, 안내 문구만 보강
 * - FabriX 응답 코드: {"responseCode":"R40001",...}       → R코드 매핑
 * - WSO2:  {"code":"900901","message","description"}      → code/description 보존
 * - OIDC:  {"statusCode":401,"code":"OIDC-TOKEN-17","message"}
 * - 비JSON 텍스트
 */
export function normalizeUpstreamError(status: number, rawBody: string): OpenAIError {
  const type = errorTypeForStatus(status);
  let json: any;
  try {
    json = JSON.parse(rawBody);
  } catch {
    const text = rawBody.trim() || `Upstream returned HTTP ${status}`;
    return openAIError(withHint(status, null, text), type);
  }

  // OpenAI 형식 (litellm)
  if (json?.error && typeof json.error === 'object' && 'message' in json.error) {
    const e = json.error;
    const code = e.code === undefined || e.code === null ? null : String(e.code);
    return {
      error: {
        message: withHint(status, code, String(e.message)),
        type: typeof e.type === 'string' && e.type !== 'None' ? e.type : type,
        param: typeof e.param === 'string' && e.param !== 'None' ? e.param : null,
        code,
      },
    };
  }

  // FabriX R코드
  const converted = fabrixErrorToOpenAI(json);
  if (converted) return converted.body;

  // WSO2 / OIDC / 기타 {code, message, description}
  if (json && typeof json === 'object') {
    const code = json.code === undefined || json.code === null ? null : String(json.code);
    const msgKey = MESSAGE_KEYS.find((k) => typeof json[k] === 'string' && json[k]);
    let message: string =
      (msgKey ? json[msgKey] : undefined) ?? (typeof json.error === 'string' ? json.error : `Upstream returned HTTP ${status}`);
    if (typeof json.description === 'string' && json.description && json.description !== message) {
      message += ` - ${json.description}`;
    }
    return openAIError(withHint(status, code, message), type, code);
  }

  return openAIError(withHint(status, null, rawBody.trim() || `Upstream returned HTTP ${status}`), type);
}

// ─────────────────────────────────────────────
// 채팅 응답 변환
// ─────────────────────────────────────────────

/**
 * 채팅 응답(또는 스트림 chunk) 객체를 OpenAI 클라이언트에 맞게 정리합니다.
 * - model: 서빙 모델명("/mnt/models") → 클라이언트가 요청한 모델 id
 * - 빈 tool_calls 배열 제거 (OpenAI 는 tool call 이 없으면 필드를 생략)
 */
export function normalizeChatObject(json: Record<string, unknown>, requestedModel: string): Record<string, unknown> {
  if ('model' in json) json.model = requestedModel;

  if (Array.isArray(json.choices)) {
    for (const choice of json.choices as Record<string, unknown>[]) {
      for (const key of ['message', 'delta']) {
        const msg = choice?.[key] as Record<string, unknown> | undefined;
        if (msg && Array.isArray(msg.tool_calls) && msg.tool_calls.length === 0) {
          delete msg.tool_calls;
        }
      }
    }
  }
  return json;
}

/**
 * 비스트리밍 채팅 응답을 변환합니다.
 * 반환: 클라이언트에 보낼 상태 코드와 JSON 문자열
 */
export function fromFabrixChatResponse(
  status: number,
  rawBody: string,
  requestedModel: string
): { status: number; body: string } {
  if (status < 200 || status >= 300) {
    return { status, body: JSON.stringify(normalizeUpstreamError(status, rawBody)) };
  }

  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return {
      status: 502,
      body: JSON.stringify(openAIError('FabriX 응답을 JSON 으로 해석할 수 없습니다: ' + rawBody.slice(0, 500), 'server_error')),
    };
  }

  // HTTP 200 + 실패 응답 코드
  const err = fabrixErrorToOpenAI(json);
  if (err && !(json as Record<string, unknown>)?.choices) {
    return { status: err.status, body: JSON.stringify(err.body) };
  }

  if (json && typeof json === 'object' && !Array.isArray(json)) {
    normalizeChatObject(json as Record<string, unknown>, requestedModel);
  }
  return { status, body: JSON.stringify(json) };
}

/**
 * SSE 한 줄을 변환합니다. "data: {...}" 줄만 처리하고 나머지("data: [DONE]", 빈 줄, 주석)는 그대로 둡니다.
 * FabriX 에러 코드가 담긴 chunk 는 OpenAI 스트림 에러 형식({"error":{...}})으로 바꿉니다.
 */
export function rewriteSseLine(line: string, requestedModel: string): string {
  const match = /^data:\s?(.*)$/.exec(line);
  if (!match) return line;

  const payload = match[1].trim();
  if (!payload || payload === '[DONE]') return line;

  try {
    const json = JSON.parse(payload);
    if (json && typeof json === 'object' && !Array.isArray(json)) {
      if (!json.choices) {
        const err = fabrixErrorToOpenAI(json);
        if (err) return `data: ${JSON.stringify(err.body)}`;
      }
      normalizeChatObject(json, requestedModel);
      return `data: ${JSON.stringify(json)}`;
    }
  } catch {
    // JSON 이 아닌 data 는 그대로 전달
  }
  return line;
}

/**
 * 청크 경계에 걸친 SSE 줄을 처리하기 위한 줄 단위 변환기.
 * push() 로 받은 데이터 중 완성된 줄만 변환해서 돌려주고, 남은 조각은 flush() 에서 처리합니다.
 */
export function createSseLineRewriter(requestedModel: string) {
  let buffer = '';
  return {
    push(chunk: string): string {
      buffer += chunk;
      const lastNewline = buffer.lastIndexOf('\n');
      if (lastNewline < 0) return '';
      const complete = buffer.slice(0, lastNewline + 1);
      buffer = buffer.slice(lastNewline + 1);
      return complete
        .split('\n')
        .map((l) => {
          // CRLF 대응
          const cr = l.endsWith('\r');
          const body = cr ? l.slice(0, -1) : l;
          return rewriteSseLine(body, requestedModel) + (cr ? '\r' : '');
        })
        .join('\n');
    },
    flush(): string {
      const rest = buffer;
      buffer = '';
      return rest ? rewriteSseLine(rest, requestedModel) : '';
    },
  };
}
