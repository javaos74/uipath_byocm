// FabriX 라우터 통합 테스트: 가짜 FabriX 서버(http)를 띄우고 프록시를 통해 OpenAI 형식으로 호출합니다.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import { fabrixRouter } from './fabrix';

interface Captured {
  method?: string;
  path?: string;
  headers?: http.IncomingHttpHeaders;
  body?: any;
}

let upstream: http.Server;
let proxy: http.Server;
let proxyUrl: string;
let captured: Captured;
let reply: (req: http.IncomingMessage, res: http.ServerResponse) => void;

beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      captured = { method: req.method, path: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
      reply(req, res);
    });
  });
  await new Promise<void>((r) => upstream.listen(0, r));
  const upstreamPort = (upstream.address() as AddressInfo).port;

  process.env.FABRIX_ENDPOINT_URL = `http://127.0.0.1:${upstreamPort}/openapi/llm`;
  process.env.FABRIX_CLIENT_KEY = 'client-key';
  process.env.FABRIX_OPENAPI_TOKEN = 'Bearer token';

  const app = express();
  app.use(express.raw({ type: '*/*', limit: '10mb' }));
  app.use('/fabrix', fabrixRouter);
  proxy = app.listen(0);
  await new Promise<void>((r) => proxy.once('listening', r));
  proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}/fabrix`;
});

afterAll(() => {
  upstream.close();
  proxy.close();
});

beforeEach(() => {
  captured = {};
  // 로그 출력 억제
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

describe('GET /fabrix/v1/models', () => {
  it('FabriX 모델 목록을 OpenAI 형식으로 변환하고 인증 헤더를 넣는다', async () => {
    reply = (_req, res) =>
      json(res, 200, [{ modelId: '312', modelGuid: 'g', name: [{ languageCode: 'ko', content: '모델' }] }]);

    const r = await fetch(`${proxyUrl}/v1/models`, { headers: { authorization: 'Bearer EMPTY' } });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      object: 'list',
      data: [{ id: '312', object: 'model', created: 0, owned_by: 'fabrix', name: '모델' }],
    });
    expect(captured.path).toBe('/openapi/llm/v1/models');
    expect(captured.headers?.['x-fabrix-client']).toBe('client-key');
    expect(captured.headers?.['x-openapi-token']).toBe('Bearer token');
    expect(captured.headers?.authorization).toBeUndefined();
  });
});

describe('POST /fabrix/v1/chat/completions', () => {
  const chatResponse = {
    id: 'chatcmpl-1',
    object: 'chat.completion',
    created: 1,
    model: '/mnt/models',
    choices: [{ index: 0, message: { role: 'assistant', content: '안녕', tool_calls: [] }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };

  it('model 을 x-llm-model-id 헤더로 보내고 응답 model 을 복원한다', async () => {
    reply = (_req, res) => json(res, 200, chatResponse);

    const r = await fetch(`${proxyUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer EMPTY' },
      body: JSON.stringify({ model: '312', messages: [{ role: 'user', content: 'hi' }], max_tokens: 64, top_p: 1 }),
    });

    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.model).toBe('312');
    expect(body.choices[0].message).toEqual({ role: 'assistant', content: '안녕' });

    expect(captured.method).toBe('POST');
    expect(captured.path).toBe('/openapi/llm/chat/completions');
    expect(captured.headers?.['x-llm-model-id']).toBe('312');
    expect(captured.body).toEqual({
      model: '/mnt/models',
      messages: [{ role: 'user', content: 'hi' }],
      max_completion_tokens: 64,
    });
  });

  it('HTTP 200 + 실패 코드를 OpenAI 에러로 변환한다', async () => {
    reply = (_req, res) => json(res, 200, { responseCode: 'R40053', responseMessage: 'no authorization' });

    const r = await fetch(`${proxyUrl}/v1/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: '999', messages: [] }),
    });
    expect(r.status).toBe(404);
    expect((await r.json()).error).toMatchObject({ code: 'R40053', message: '[R40053] no authorization' });
  });

  it('스트리밍 응답의 model 을 chunk 단위로 교체한다 (한글 멀티바이트 경계 포함)', async () => {
    reply = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const payload = Buffer.from(
        'data: {"id":"c","object":"chat.completion.chunk","model":"/mnt/models","choices":[{"index":0,"delta":{"content":"안녕하세요"}}]}\n\n' +
          'data: [DONE]\n\n'
      );
      // 한글 바이트 중간에서 잘라 전송
      const cut = payload.indexOf(Buffer.from('녕')) + 1;
      res.write(payload.subarray(0, cut));
      setTimeout(() => res.end(payload.subarray(cut)), 10);
    };

    const r = await fetch(`${proxyUrl}/v1/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: '312', messages: [], stream: true }),
    });
    expect(r.headers.get('content-type')).toContain('text/event-stream');
    const text = await r.text();
    expect(text).toBe(
      'data: {"id":"c","object":"chat.completion.chunk","model":"312","choices":[{"index":0,"delta":{"content":"안녕하세요"}}]}\n\n' +
        'data: [DONE]\n\n'
    );
  });

  it('model 이 없으면 400, body 가 JSON 이 아니면 400', async () => {
    const noModel = await fetch(`${proxyUrl}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ messages: [] }) });
    expect(noModel.status).toBe(400);
    expect((await noModel.json()).error.code).toBe('model_required');

    const bad = await fetch(`${proxyUrl}/v1/chat/completions`, { method: 'POST', body: 'nope' });
    expect(bad.status).toBe(400);
  });

  it('업스트림 연결 실패 시 502 OpenAI 에러', async () => {
    const saved = process.env.FABRIX_ENDPOINT_URL;
    process.env.FABRIX_ENDPOINT_URL = 'http://127.0.0.1:1/openapi/llm';
    try {
      const r = await fetch(`${proxyUrl}/v1/chat/completions`, {
        method: 'POST',
        body: JSON.stringify({ model: '312', messages: [] }),
      });
      expect(r.status).toBe(502);
      expect((await r.json()).error.type).toBe('server_error');
    } finally {
      process.env.FABRIX_ENDPOINT_URL = saved;
    }
  });
});
