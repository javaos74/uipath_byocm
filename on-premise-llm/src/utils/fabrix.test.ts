import { describe, it, expect } from 'vitest';
import {
  loadFabrixConfig,
  buildFabrixUrl,
  buildFabrixHeaders,
  toOpenAIModels,
  toFabrixChatRequest,
  fromFabrixChatResponse,
  fabrixErrorToOpenAI,
  normalizeUpstreamError,
  rewriteSseLine,
  createSseLineRewriter,
  normalizeFabrixBasePath,
  withBearer,
} from './fabrix';
import type { FabrixConfig } from './fabrix';

const baseConfig = (): FabrixConfig => ({
  endpoint: new URL('https://fabrix.example.com/openapi/llm'),
  clientKey: 'client-key',
  openapiToken: 'Bearer token',
  userEmail: undefined,
  modelNameMap: {},
  defaultModelName: '/mnt/models',
  removeParams: [],
  tlsInsecure: false,
});

describe('loadFabrixConfig', () => {
  it('환경변수에서 설정을 읽는다', () => {
    const cfg = loadFabrixConfig({
      FABRIX_ENDPOINT_URL: 'https://h/openapi/llm',
      FABRIX_CLIENT_KEY: 'c',
      FABRIX_OPENAPI_TOKEN: 'Bearer t',
      FABRIX_MODEL_NAME_MAP: '{"312":"/mnt/a"}',
      FABRIX_REMOVE_PARAMS: 'parallel_tool_calls, tool_choice',
      FABRIX_TLS_INSECURE: 'true',
    });
    expect(cfg.endpoint.hostname).toBe('h');
    expect(cfg.modelNameMap).toEqual({ '312': '/mnt/a' });
    expect(cfg.defaultModelName).toBe('/mnt/models');
    expect(cfg.removeParams).toEqual(['parallel_tool_calls', 'tool_choice']);
    expect(cfg.tlsInsecure).toBe(true);
  });

  it('FABRIX_DEFAULT_MODEL_NAME 을 빈 문자열로 주면 그대로 유지한다', () => {
    const cfg = loadFabrixConfig({ FABRIX_ENDPOINT_URL: 'https://h', FABRIX_DEFAULT_MODEL_NAME: '' });
    expect(cfg.defaultModelName).toBe('');
  });

  it('FABRIX_ENDPOINT_URL 이 없거나 잘못되면 에러', () => {
    expect(() => loadFabrixConfig({})).toThrow(/FABRIX_ENDPOINT_URL/);
    expect(() => loadFabrixConfig({ FABRIX_ENDPOINT_URL: 'not a url' })).toThrow(/형식/);
    expect(() => loadFabrixConfig({ FABRIX_ENDPOINT_URL: 'https://h', FABRIX_MODEL_NAME_MAP: '{' })).toThrow(/JSON/);
  });
});

describe('buildFabrixUrl', () => {
  it('models 는 /v1 을 붙이고 chat 은 /v1 없이 붙인다', () => {
    const ep = new URL('https://h:8443/openapi/llm/');
    expect(buildFabrixUrl(ep, 'models').toString()).toBe('https://h:8443/openapi/llm/v1/models');
    expect(buildFabrixUrl(ep, 'chat').toString()).toBe('https://h:8443/openapi/llm/chat/completions');
  });
});

describe('normalizeFabrixBasePath', () => {
  it('발급 Endpoint 만 넣어도 /openapi/llm 을 붙이고, API 경로까지 붙여 넣으면 잘라낸다', () => {
    const cases = [
      '/sds/trial/api-llm',
      '/sds/trial/api-llm/',
      '/sds/trial/api-llm/openapi/llm',
      '/sds/trial/api-llm/openapi/llm/',
      '/sds/trial/api-llm/openapi/llm/v1',
      '/sds/trial/api-llm/openapi/llm/v1/models',
      '/sds/trial/api-llm/openapi/llm/chat/completions',
      '/sds/trial/api-llm/OpenAPI/LLM/v1/chat/completions',
    ];
    for (const c of cases) {
      expect(normalizeFabrixBasePath(c).toLowerCase(), c).toBe('/sds/trial/api-llm/openapi/llm');
    }
    expect(normalizeFabrixBasePath('/')).toBe('/openapi/llm');
  });

  it('buildFabrixUrl 도 정규화된 경로를 사용한다', () => {
    const ep = new URL('https://h/sds/trial/api-llm');
    expect(buildFabrixUrl(ep, 'chat').toString()).toBe('https://h/sds/trial/api-llm/openapi/llm/chat/completions');
  });
});

describe('withBearer', () => {
  it('Bearer 접두사가 없으면 붙이고, 있으면 유지한다', () => {
    expect(withBearer('eyJ4')).toBe('Bearer eyJ4');
    expect(withBearer('  Bearer eyJ4 ')).toBe('Bearer eyJ4');
    expect(withBearer('bearer eyJ4')).toBe('bearer eyJ4');
  });
});

describe('buildFabrixHeaders', () => {
  it('토큰에 Bearer 접두사가 없으면 붙인다', () => {
    const cfg = { ...baseConfig(), openapiToken: 'eyJraw' };
    expect(buildFabrixHeaders({}, cfg)['x-openapi-token']).toBe('Bearer eyJraw');
    expect(buildFabrixHeaders({ 'x-openapi-token': 'eyJclient' }, cfg)['x-openapi-token']).toBe('Bearer eyJclient');
  });

  it('환경변수 인증값과 모델 id 헤더를 넣고 클라이언트 Authorization/host 는 전달하지 않는다', () => {
    const h = buildFabrixHeaders(
      { authorization: 'Bearer EMPTY', host: 'proxy', accept: 'text/event-stream' },
      baseConfig(),
      '312'
    );
    expect(h).toEqual({
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'x-fabrix-client': 'client-key',
      'x-openapi-token': 'Bearer token',
      'x-llm-model-id': '312',
    });
  });

  it('클라이언트가 보낸 x-* 헤더가 환경변수보다 우선한다', () => {
    const h = buildFabrixHeaders(
      { 'x-fabrix-client': 'c2', 'x-openapi-token': 'Bearer t2', 'x-generative-ai-user-email': 'a@b.c' },
      baseConfig()
    );
    expect(h['x-fabrix-client']).toBe('c2');
    expect(h['x-openapi-token']).toBe('Bearer t2');
    expect(h['x-generative-ai-user-email']).toBe('a@b.c');
  });

  it('토큰 환경변수가 없으면 Authorization 헤더 값을 토큰으로 사용한다 (EMPTY 제외)', () => {
    const cfg = { ...baseConfig(), openapiToken: undefined };
    expect(buildFabrixHeaders({ authorization: 'Bearer real' }, cfg)['x-openapi-token']).toBe('Bearer real');
    expect(buildFabrixHeaders({ authorization: 'Bearer EMPTY' }, cfg)['x-openapi-token']).toBeUndefined();
  });
});

describe('toOpenAIModels', () => {
  const fabrixModel = {
    modelId: 312,
    modelGuid: 'uuid-1',
    name: [
      { languageCode: 'en', content: 'Model EN' },
      { languageCode: 'ko', content: '모델명' },
    ],
    description: [{ languageCode: 'ko', content: '설명' }],
  };

  it('최상위 배열 응답을 OpenAI 모델 목록으로 변환한다 (ko 이름 우선)', () => {
    expect(toOpenAIModels([fabrixModel])).toEqual({
      object: 'list',
      data: [{ id: '312', object: 'model', created: 0, owned_by: 'fabrix', name: '모델명', description: '설명' }],
    });
  });

  it('data / 중첩 객체로 감싼 응답도 지원한다', () => {
    expect(toOpenAIModels({ data: [fabrixModel] })?.data[0].id).toBe('312');
    expect(toOpenAIModels({ responseCode: 'R20000', result: { list: [fabrixModel] } })?.data[0].id).toBe('312');
  });

  it('deprecated 필드(modelName)로 이름을 보완하고 modelId 가 없으면 modelGuid 를 쓴다', () => {
    const out = toOpenAIModels([{ modelGuid: 'g-1', modelName: 'legacy' }]);
    expect(out?.data[0]).toMatchObject({ id: 'g-1', name: 'legacy' });
  });

  it('FabriX 형식이 아니면 null', () => {
    expect(toOpenAIModels({ object: 'list', data: [{ id: 'gpt' }] })).toBeNull();
    expect(toOpenAIModels('x')).toBeNull();
  });
});

describe('toFabrixChatRequest', () => {
  it('model 을 헤더용 id 로 빼고 body.model 은 서빙 모델명으로 바꾼다', () => {
    const out = toFabrixChatRequest({ model: '312', messages: [] }, baseConfig());
    expect(out).toEqual({ modelId: '312', body: { model: '/mnt/models', messages: [] } });
  });

  it('modelNameMap 에 있으면 매핑값을 사용하고, 기본값이 빈 문자열이면 model 을 제거한다', () => {
    const cfg = { ...baseConfig(), modelNameMap: { '312': '/mnt/custom' }, defaultModelName: '' };
    expect(toFabrixChatRequest({ model: '312' }, cfg)?.body.model).toBe('/mnt/custom');
    expect(toFabrixChatRequest({ model: '999' }, cfg)?.body).not.toHaveProperty('model');
  });

  it('max_tokens 를 max_completion_tokens 로 옮긴다 (기존 값 우선)', () => {
    expect(toFabrixChatRequest({ model: 'm', max_tokens: 100 }, baseConfig())?.body).toMatchObject({
      max_completion_tokens: 100,
    });
    const both = toFabrixChatRequest({ model: 'm', max_tokens: 100, max_completion_tokens: 50 }, baseConfig())?.body;
    expect(both?.max_completion_tokens).toBe(50);
    expect(both).not.toHaveProperty('max_tokens');
  });

  it('top_p 가 (0,1) 범위를 벗어나면 제거한다', () => {
    expect(toFabrixChatRequest({ model: 'm', top_p: 1 }, baseConfig())?.body).not.toHaveProperty('top_p');
    expect(toFabrixChatRequest({ model: 'm', top_p: 0 }, baseConfig())?.body).not.toHaveProperty('top_p');
    expect(toFabrixChatRequest({ model: 'm', top_p: 0.95 }, baseConfig())?.body.top_p).toBe(0.95);
  });

  it('stream 이 아니면 stream_options 를 제거하고, removeParams 를 적용한다', () => {
    const cfg = { ...baseConfig(), removeParams: ['parallel_tool_calls'] };
    const body = toFabrixChatRequest(
      { model: 'm', stream: false, stream_options: { include_usage: true }, parallel_tool_calls: false },
      cfg
    )?.body;
    expect(body).not.toHaveProperty('stream_options');
    expect(body).not.toHaveProperty('parallel_tool_calls');

    const streamBody = toFabrixChatRequest({ model: 'm', stream: true, stream_options: { include_usage: true } }, cfg)?.body;
    expect(streamBody?.stream_options).toEqual({ include_usage: true });
  });

  it('model 이 없으면 fallback(헤더) 값을 쓰고, 둘 다 없으면 null', () => {
    expect(toFabrixChatRequest({ messages: [] }, baseConfig(), '777')?.modelId).toBe('777');
    expect(toFabrixChatRequest({ messages: [] }, baseConfig())).toBeNull();
  });

  it('원본 객체는 변경하지 않는다', () => {
    const original = { model: '312', max_tokens: 10 };
    toFabrixChatRequest(original, baseConfig());
    expect(original).toEqual({ model: '312', max_tokens: 10 });
  });
});

describe('fromFabrixChatResponse', () => {
  const upstream = {
    id: 'chatcmpl-1',
    object: 'chat.completion',
    created: 1,
    model: '/mnt/models',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: 'hi', tool_calls: [] },
        logprobs: null,
        finish_reason: 'stop',
        stop_reason: null,
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };

  it('model 을 요청 id 로 바꾸고 빈 tool_calls 를 제거한다', () => {
    const out = fromFabrixChatResponse(200, JSON.stringify(upstream), '312');
    const json = JSON.parse(out.body);
    expect(out.status).toBe(200);
    expect(json.model).toBe('312');
    expect(json.choices[0].message).toEqual({ role: 'assistant', content: 'hi' });
  });

  it('tool_calls 가 있으면 유지한다', () => {
    const withTools = structuredClone(upstream);
    (withTools.choices[0].message as any).tool_calls = [{ id: 'c1', type: 'function', function: { name: 'add', arguments: '{}' } }];
    const json = JSON.parse(fromFabrixChatResponse(200, JSON.stringify(withTools), '312').body);
    expect(json.choices[0].message.tool_calls).toHaveLength(1);
  });

  it('HTTP 200 + 실패 응답 코드는 OpenAI 에러로 변환한다', () => {
    const out = fromFabrixChatResponse(200, JSON.stringify({ responseCode: 'R40010', responseMessage: 'too many' }), '312');
    expect(out.status).toBe(429);
    expect(JSON.parse(out.body)).toEqual({
      error: { message: '[R40010] too many', type: 'rate_limit_error', param: null, code: 'R40010' },
    });
  });

  it('HTTP 200 + R2xxxx 실패 코드(메시지 없음)는 기본 설명으로 502 를 반환한다', () => {
    const out = fromFabrixChatResponse(200, JSON.stringify({ code: 'R20003' }), '312');
    expect(out.status).toBe(502);
    expect(JSON.parse(out.body).error.message).toBe('[R20003] error occurred during api call');
  });

  it('비 2xx 응답은 상태를 유지하고 OpenAI 에러 형식으로 감싼다', () => {
    const out = fromFabrixChatResponse(400, JSON.stringify({ code: 'R40053', message: 'no auth' }), '312');
    expect(out.status).toBe(400);
    expect(JSON.parse(out.body).error.code).toBe('R40053');

    const raw = fromFabrixChatResponse(503, 'Service Unavailable', '312');
    expect(JSON.parse(raw.body).error).toMatchObject({ message: 'Service Unavailable', type: 'server_error' });
  });

  it('2xx 인데 JSON 이 아니면 502', () => {
    expect(fromFabrixChatResponse(200, '<html>', '312').status).toBe(502);
  });
});

describe('fabrixErrorToOpenAI / normalizeUpstreamError', () => {
  it('R20000 과 코드 없는 응답은 에러가 아니다', () => {
    expect(fabrixErrorToOpenAI({ responseCode: 'R20000' })).toBeNull();
    expect(fabrixErrorToOpenAI({ foo: 1 })).toBeNull();
  });

  it('WSO2 에러는 code/description 을 보존하고 토큰 안내를 붙인다', () => {
    const e = normalizeUpstreamError(
      401,
      JSON.stringify({ code: '900901', message: 'Invalid Credentials', description: 'Access failure for API: /sds/trial/api-llm/v1' })
    );
    expect(e.error.code).toBe('900901');
    expect(e.error.type).toBe('authentication_error');
    expect(e.error.message).toContain('Invalid Credentials - Access failure for API');
    expect(e.error.message).toContain('FABRIX_OPENAPI_TOKEN');
  });

  it('OIDC 에러는 client 키 안내를 붙인다', () => {
    const e = normalizeUpstreamError(
      401,
      JSON.stringify({ statusCode: 401, code: 'OIDC-TOKEN-17', error: 'Unauthorized', message: 'Unauthorized' })
    );
    expect(e.error.code).toBe('OIDC-TOKEN-17');
    expect(e.error.message).toContain('FABRIX_CLIENT_KEY');
  });

  it('litellm 에러는 OpenAI 형식을 유지하고 모델 헤더 안내를 붙인다', () => {
    const e = normalizeUpstreamError(
      404,
      JSON.stringify({
        error: { message: 'FabriX model could not be resolved from the provided model headers.', type: 'auth_error', param: 'None', code: '404' },
      })
    );
    expect(e.error).toMatchObject({ type: 'auth_error', param: null, code: '404' });
    expect(e.error.message).toContain('x-llm-model-id');
  });

  it('WSO2 호출 한도 초과는 rate_limit_error', () => {
    const e = normalizeUpstreamError(429, JSON.stringify({ code: '900804', message: 'Message throttled out', description: 'You have exceeded your quota' }));
    expect(e.error.type).toBe('rate_limit_error');
    expect(e.error.code).toBe('900804');
  });

  it('이미 OpenAI 에러 형식이면 그대로 둔다', () => {
    const e = { error: { message: 'bad', type: 'x', param: null, code: null } };
    expect(normalizeUpstreamError(400, JSON.stringify(e))).toEqual(e);
  });
});

describe('SSE 변환', () => {
  it('data 줄의 model 을 바꾸고 빈 tool_calls 를 제거한다', () => {
    const line = 'data: {"id":"c","object":"chat.completion.chunk","model":"/mnt/models","choices":[{"index":0,"delta":{"content":"안","tool_calls":[]}}]}';
    const out = JSON.parse(rewriteSseLine(line, '312').slice(6));
    expect(out.model).toBe('312');
    expect(out.choices[0].delta).toEqual({ content: '안' });
  });

  it('[DONE], 빈 줄, 비JSON 은 그대로 둔다', () => {
    expect(rewriteSseLine('data: [DONE]', '312')).toBe('data: [DONE]');
    expect(rewriteSseLine('', '312')).toBe('');
    expect(rewriteSseLine(': ping', '312')).toBe(': ping');
  });

  it('에러 코드 chunk 는 OpenAI 에러 이벤트로 바꾼다', () => {
    const out = rewriteSseLine('data: {"responseCode":"R40011"}', '312');
    expect(JSON.parse(out.slice(6)).error.code).toBe('R40011');
  });

  it('청크 경계에 걸친 줄을 이어 붙여 처리한다', () => {
    const rw = createSseLineRewriter('312');
    const full = 'data: {"model":"/mnt/models","choices":[]}\n\ndata: [DONE]\n\n';
    const parts = [full.slice(0, 10), full.slice(10, 30), full.slice(30)];
    const out = parts.map((p) => rw.push(p)).join('') + rw.flush();
    expect(out).toBe('data: {"model":"312","choices":[]}\n\ndata: [DONE]\n\n');
  });
});
