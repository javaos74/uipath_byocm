# ClovaX Proxy - Express + TypeScript 기반 LLM 프록시 서버

Naver HyperClovaX, Upstage Solar-Pro3, Exaone(Friendli)의 OpenAI 호환 API를 UiPath BYOCM으로 사용할 때 발생하는 호환성 이슈를 보정하는 프록시 서버입니다.

Samsung SDS FabriX LLM Serving API도 OpenAI v1 형식으로 다시 구성해 제공합니다. **(작업 중: 실제 FabriX 서버 응답 테스트 전)**

## 경로 매핑

### HyperClovaX

ClovaX의 OpenAI 호환 API는 `/v1/openai` 하위에 위치하므로 경로를 변환합니다.

```text
/clovax/v1/chat/completions → clovastudio.stream.ntruss.com/v1/openai/chat/completions
/clovax/v1/models           → clovastudio.stream.ntruss.com/v1/openai/models
/clovax/v1/embeddings       → clovastudio.stream.ntruss.com/v1/openai/embeddings
```

### Upstage Solar-Pro3

Upstage는 표준 `/v1` 경로를 사용하므로 경로 변환 없이 그대로 전달합니다.

```text
/upstage/v1/chat/completions → api.upstage.ai/v1/chat/completions
/upstage/v1/models           → api.upstage.ai/v1/models
/upstage/v1/embeddings       → api.upstage.ai/v1/embeddings
```

### Samsung SDS FabriX (LLM Serving APIs) — 🚧 작업 중

> **⚠️ 작업 중 (WIP)**: FabriX 가이드 문서(「5. LLM Serving APIs」)와 공개된 외부 FabriX 클라이언트 구현을 참고해 만들었고,
> 실제 FabriX 서버에 연결한 응답 테스트는 아직 하지 않았습니다. 가짜 업스트림 서버를 쓴 단위·통합 테스트만 통과한 상태입니다.
>
> 외부 구현에서 확인된 내용 (공식 문서 아님):
> - 내부 구조는 WSO2 게이트웨이 → OIDC → litellm 프록시 → vLLM, 모델은 `x-llm-model-id` 헤더로만 선택 (body `model`은 무시)
> - `/v1/models` 응답은 최상위 배열 (`modelId`는 숫자)
> - 에러는 PDF의 `R*****` 코드가 아니라 계층별 형식(WSO2 `{"code":"900901",...}`, OIDC `{"code":"OIDC-...",...}`, litellm `{"error":{...}}`)
>
> 실제 환경에서 확인할 항목:
> - 위 응답·에러 형식이 우리 테넌트에서도 같은지
> - 스트리밍(SSE)과 tool calling 동작, 추론형 모델의 `delta.reasoning` 처리
> - 추론형 모델에 작은 `max_tokens`를 주면 `content`가 `null`로 올 수 있음 (게이트웨이 기본값 16384)
>
> 확인할 때는 `LOG_MODELS_RESPONSE=true`, `LOG_LEVEL=debug`로 실행해 원본 응답을 로그로 남기세요.

FabriX는 OpenAI와 경로·인증·모델 지정 방식이 달라서 경로 변환만이 아니라 요청과 응답을 OpenAI v1 형식으로 다시 구성합니다.
대상 URL은 Open API 신청 시 발급되는 `FABRIX_ENDPOINT_URL` 기준입니다.

```text
GET  /fabrix/v1/models           → {FABRIX_ENDPOINT_URL}/v1/models        (응답을 OpenAI 모델 목록으로 변환)
POST /fabrix/v1/chat/completions → {FABRIX_ENDPOINT_URL}/chat/completions  (/v1 없음, stream 지원)
```

| 구분 | OpenAI (클라이언트) | FabriX (업스트림) |
| --- | --- | --- |
| 모델 목록 | `{object:"list", data:[{id,...}]}` | `[{modelId, modelGuid, name:[{languageCode,content}], ...}]` → `id = modelId` |
| 모델 지정 | `body.model = "312"` | `x-llm-model-id: 312` 헤더 + `body.model = "/mnt/models"`(서빙 모델명) |
| 인증 | `Authorization: Bearer <아무 값/EMPTY>` | `x-fabrix-client`, `x-openapi-token` (환경변수에서 주입) |
| `max_tokens` | 사용 | `max_completion_tokens`로 변환 (deprecated) |
| `top_p` | 기본 1 | 0 < top_p < 1 만 허용 → 범위 밖이면 제거 |
| 응답 `model` | 요청한 id | `/mnt/models` → 요청 id로 복원 (스트림 chunk 포함) |
| 에러 | `{error:{message,type,code}}` + 4xx/5xx | WSO2·OIDC·litellm 계층별 에러, PDF의 `R*****` 응답 코드(일부는 HTTP 200) → 상태 코드/에러 형식 변환 |

인증 헤더 우선순위: 클라이언트가 보낸 `x-fabrix-client`/`x-openapi-token` > 환경변수 > `Authorization` 헤더(토큰만, `EMPTY` 제외).
`x-openapi-token`에 `Bearer ` 접두사가 없으면 자동으로 붙입니다.

`FABRIX_ENDPOINT_URL`에는 발급받은 Endpoint URL만 넣으면 됩니다 (예: `https://host/sds/trial/api-llm`). `/openapi/llm`은 자동으로 붙이고,
`/openapi/llm`, `/v1/models`, `/chat/completions`까지 붙여 넣어도 잘라내서 처리합니다.

에러는 OpenAI 형식(`{error:{message,type,code}}`)으로 바꾸고, 원인별 설정 안내를 메시지에 덧붙입니다.
(예: WSO2 `900901` → `FABRIX_OPENAPI_TOKEN` 확인, OIDC → `FABRIX_CLIENT_KEY` 확인, 모델 헤더 오류 → `model` 값 확인)

## 요청 Body 변환

`/v1/chat/completions` 요청에 대해서만 벤더별 변환 규칙을 적용합니다. `/v1/models`와 `/v1/embeddings`는 변환 없이 그대로 전달합니다.

### HyperClovaX

| 파라미터 | 변환 | 사유 |
| --- | --- | --- |
| `parallel_tool_calls` | `true`로 강제 설정 | `false` 처리 시 오류 발생 |
| `tool_choice` | `"auto"`로 강제 설정 | 특정 `tool_choice` 값 미지원 |

### Upstage Solar-Pro3

| 파라미터 | 변환 | 사유 |
| --- | --- | --- |
| `parallel_tool_calls` | 키 제거 | 해당 파라미터 미지원 |
| `tool_choice` | `"required"`로 강제 설정 | 특정 `tool_choice` 값 미지원 |

## 구성

```text
src/
├── app.ts              # Express 앱 진입점 (HTTP/HTTPS 듀얼 모드)
├── types.ts            # 공통 타입 정의
├── routes/
│   ├── clovax.ts       # HyperClovaX 라우터
│   ├── upstage.ts      # Upstage 라우터
│   ├── exaone.ts       # Exaone(Friendli) 라우터
│   └── fabrix.ts       # FabriX 라우터 (OpenAI v1 재구성)
└── utils/
    ├── proxy.ts        # 공통 프록시 및 body 변환 유틸
    ├── proxy.test.ts   # 프록시 유틸 테스트
    ├── fabrix.ts       # FabriX ↔ OpenAI 변환 함수
    ├── upstream.ts     # http/https 업스트림 요청 유틸
    └── logger.ts       # 로그 레벨 유틸
```

## 실행

```bash
# Docker 이미지 빌드 및 push
./build-docker-image.sh

# 로컬 개발
npm run dev

# 프로덕션
npm run build && npm start
```

## 환경변수

| 변수 | 기본값 | 설명 |
| --- | --- | --- |
| `PORT` | `8080` | 서버 포트 |
| `LOG_LEVEL` | `info` | 로그 레벨 (`debug`, `info`, `warn`, `error`) |
| `LOG_MODELS_RESPONSE` | `false` | `true`면 `/v1/models` 응답(모델 id 목록, 전체 body)을 info 레벨로 출력. 기본은 body를 debug 레벨로만 기록 |
| `TLS_CERT` | - | HTTPS 인증서 파일 경로 |
| `TLS_KEY` | - | HTTPS 키 파일 경로 |
| `FABRIX_ENDPOINT_URL` | - | FabriX 발급 Endpoint URL (예: `https://host/sds/trial/api-llm`, `/openapi/llm`은 자동 추가) |
| `FABRIX_CLIENT_KEY` | - | `x-fabrix-client` 값 |
| `FABRIX_OPENAPI_TOKEN` | - | `x-openapi-token` 값 (`Bearer ` 접두사 생략 가능) |
| `FABRIX_USER_EMAIL` | - | `x-generative-ai-user-email` 값 (선택) |
| `FABRIX_MODEL_NAME_MAP` | `{}` | modelId → body `model` 매핑 JSON (예: `{"312":"/mnt/models"}`) |
| `FABRIX_DEFAULT_MODEL_NAME` | `/mnt/models` | 매핑이 없을 때 body `model` 값. 빈 문자열이면 `model` 제거 |
| `FABRIX_REMOVE_PARAMS` | - | 요청에서 제거할 파라미터 (쉼표 구분, 예: `parallel_tool_calls,tool_choice`) |
| `FABRIX_TLS_INSECURE` | `false` | `true`면 사설 인증서 검증 생략 |
| `FABRIX_TIMEOUT_MS` | `300000` | 업스트림 타임아웃 (ms) |
