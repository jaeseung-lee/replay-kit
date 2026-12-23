# replay-kit

웹 앱의 사용 화면을 녹화해 내 서버에 저장하고 다시 보는 패키지다. 어떤 제품에도 의존하지 않으며, 서버 한 대로 여러 프로젝트를 받는다.

| 패키지 | 하는 일 |
| --- | --- |
| `@jaeseung-lee/replay-recorder` | 브라우저에서 화면과 오류를 기록해 보낸다 |
| `@jaeseung-lee/replay-server` | 기록을 받아 저장하고, 재생 화면을 보여 준다 |

글자와 입력값은 브라우저를 떠나기 전에 가려진다. 무엇이 남고 무엇이 남지 않는지는 [설계 문서](docs/design.md#가림-규칙)에 있다.

## 예제 실행

Node 22.18 이상이 필요하다.

```bash
npm ci
```

```bash
npm run example
```

`http://localhost:4190`에서 녹화를 허용하고 눌러 본 뒤 탭을 닫는다. 15초쯤 지나 `http://localhost:4180`을 열고, 콘솔에 나온 관리자 토큰을 넣으면 재생할 수 있다. 예제를 끄면 기록도 지워진다.

## 웹 앱에 붙이기

```ts
import { createReplay } from "@jaeseung-lee/replay-recorder";

const replay = createReplay({
  endpoint: "https://replay.example.com",
  projectKey: "프로젝트의 공개 키",
  shouldRecord: (url) => url.pathname.startsWith("/orders"),
  release: "배포 버전",
});

// 사용자가 녹화를 허용한 뒤에 부른다.
replay.start();

// 허용을 취소하거나 로그아웃할 때 부른다.
replay.stop();
```

| 옵션 | 설명 |
| --- | --- |
| `shouldRecord` | 녹화해도 되는 화면. 필수이며 기본값이 없다 |
| `release` | 배포 버전. 오류가 난 코드를 찾을 때 쓴다 |
| `tags` | 역할처럼 짧은 정보 10개까지. 개인정보를 넣지 않는다 |
| `sampleRate` | 녹화할 세션의 비율, 0~1. 기본 1 |
| `showText` | 글자를 그대로 보여도 되는 요소의 CSS 선택자. 예: `"button, label"` |
| `keepAttributes` | 추가로 남길 HTML 속성 |
| `maskUrl` | 주소를 가리는 방법을 직접 정한다 |

HTML에서도 정할 수 있다.

| 속성 | 뜻 |
| --- | --- |
| `data-replay-show` | 이 안의 글자는 그대로 보인다. 고정 문구에만 쓴다 |
| `data-replay-hide` | 드러낸 곳 안에서 다시 가린다 |
| `data-replay-block` | 통째로 빈 상자로 바꾼다 |

사이트가 CSP를 쓰면 `connect-src`에 서버 주소를 넣는다.

## 서버 실행

`replay.config.json`:

```json
{
  "port": 4180,
  "dataDir": "data",
  "projects": [
    {
      "id": "my-app",
      "key": "16자 이상의 임의 문자열",
      "origins": ["https://example.com", "https://*.example.com"],
      "retentionDays": 30
    }
  ]
}
```

```bash
REPLAY_ADMIN_TOKEN="24자 이상의 비밀값" npx replay-server replay.config.json
```

- `key`는 웹 앱에 들어가 누구나 볼 수 있다. 쓰기만 되고 읽을 수는 없다.
- `REPLAY_ADMIN_TOKEN`은 모든 프로젝트의 녹화를 읽고 지울 수 있다. 웹 앱이나 저장소에 넣지 않는다.
- 기본으로 이 컴퓨터에서만 접속된다. 공개할 때는 HTTPS를 처리하는 프록시 뒤에 둔다.
- 세션은 마지막 기록에서 35분이 지나면 목록에 나타난다(`completeAfterMinutes`).

저장소를 바꾸려면 `ReplayStore`(`put`, `get`, `list`, `delete`)를 구현해 `createReplayServer`에 넘긴다.

## 관리자 API

`Authorization: Bearer <관리자 토큰>`이 필요하다.

| 요청 | 결과 |
| --- | --- |
| `GET /v1/projects` | 프로젝트 ID 목록 |
| `GET /v1/projects/{id}/sessions` | 세션 요약, 최신순 |
| `GET /v1/projects/{id}/sessions/{session}` | rrweb 이벤트 전체 |
| `DELETE /v1/projects/{id}/sessions/{session}` | 세션 삭제 |

## 개발

```bash
npm test
```

설치된 Chrome으로 예제를 조작해, 비밀값이 서버에 하나도 도착하지 않는지까지 확인한다. rrweb 버전을 올릴 때 반드시 돌린다.
