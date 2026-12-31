# replay-kit

웹과 React Native 앱의 사용 화면을 녹화해 내 서버에 저장하고 다시 보는 패키지다. 어떤 제품에도 의존하지 않으며, 서버 한 대로 여러 프로젝트를 받는다.

| 패키지 | 하는 일 |
| --- | --- |
| `@jaeseung-lee/replay-recorder` | 브라우저에서 화면과 오류를 기록해 보낸다 |
| `@jaeseung-lee/replay-recorder-native` | React Native 앱에서 같은 일을 한다. 네이티브 모듈이 없다 |
| `@jaeseung-lee/replay-server` | 기록을 받아 저장하고, 재생 화면과 하루 보고서를 보여 준다 |

화면에 쓰인 글자는 그대로 남고, 이용자가 입력한 것과 이미지는 기기를 떠나기 전에 가려진다. 무엇이 남고 무엇이 남지 않는지는 [설계 문서](docs/design.md#가림-규칙)에 있다.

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

// 사용자가 허용한 뒤에, 또는 거부하지 않은 사용자에게만 부른다.
replay.start();

// 사용자가 거부할 때 부른다.
replay.stop();
```

| 옵션 | 설명 |
| --- | --- |
| `shouldRecord` | 녹화해도 되는 화면. 필수이며 기본값이 없다 |
| `release` | 배포 버전. 오류가 난 코드를 찾을 때 쓴다 |
| `tags` | 역할처럼 짧은 정보 10개까지. 개인정보를 넣지 않는다 |
| `sampleRate` | 녹화할 세션의 비율, 0~1. 기본 1 |
| `privateWords` | 이용자가 입력했고 화면에 다시 나올 수 있는 말(이름, 문의 내용 등)의 `Set`. 화면 글자는 그대로 남지만 이 말은 `*`가 된다. 녹화 중에 더해도 된다 |
| `keepAttributes` | 추가로 남길 HTML 속성. `[data-size="sm"]`처럼 페이지의 CSS가 고르는 속성은 저절로 남는다 |
| `maskUrl` | 주소를 가리는 방법을 직접 정한다 |

HTML에서도 정할 수 있다.

| 속성 | 뜻 |
| --- | --- |
| `data-replay-hide` | 이 안의 글자를 모두 가린다 |
| `data-replay-block` | 통째로 빈 상자로 바꾼다 |

사이트가 CSP를 쓰면 `connect-src`에 서버 주소를 넣는다.

## React Native 앱에 붙이기

```tsx
import { createNativeReplay } from "@jaeseung-lee/replay-recorder-native";

const replay = createNativeReplay({
  endpoint: "https://replay.example.com",
  projectKey: "프로젝트의 공개 키",
  app: "my-app",
  shouldRecord: (path) => path.startsWith("/orders"),
  release: "앱 버전",
});

function Root() {
  const pathname = usePathname();
  // 새 화면이 그려지기 전에 알려야 녹화하지 않을 화면이 찍히지 않는다.
  useLayoutEffect(() => replay.showScreen(pathname), [pathname]);
  useEffect(() => replay.start(), []);
  return (
    <View style={{ flex: 1 }} {...replay.rootProps}>
      <App />
    </View>
  );
}
```

`release`, `tags`, `sampleRate`는 웹과 같다. 사람이 쓰지 않는 기기는 `unattended: true`로 화면 없이 오류만 남긴다. 화면은 React Native 0.82부터 녹화된다. 나머지는 [앱 녹화](docs/design.md#앱-녹화)에 있다.

서버에는 앱마다 `nativeApp`을 켠 프로젝트를 만든다.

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
- 앱의 프로젝트는 `origins`를 `[]`로 두고 `"nativeApp": true`를 넣는다. 주소로 막을 수 없으므로 웹과 키를 나눈다.
- `REPLAY_ADMIN_TOKEN`은 모든 프로젝트의 녹화를 읽고 지울 수 있다. 웹 앱이나 저장소에 넣지 않는다.
- `REPLAY_REPORT_TOKEN`을 정하면 그 값으로 보고서만 읽을 수 있다. 24자 이상이고 관리자 토큰과 달라야 한다.
- 매일 새벽 5시에 전날의 [보고서](docs/nightly-analysis.md)를 만든다. 날짜는 설정의 `timeZone`(예: `"Asia/Tokyo"`)을 따르고, 없으면 UTC다.
- 기본으로 이 컴퓨터에서만 접속된다. 공개할 때는 HTTPS를 처리하는 프록시 뒤에 둔다.
- 스스로 봇이라고 밝힌 방문은 녹화하지 않는다. 화면 없는 Chrome(`HeadlessChrome`)도 봇이다. 자동 테스트로 녹화를 확인하려면 브라우저를 켤 때 `--user-agent`로 다른 이름을 준다.
- 세션은 마지막 기록에서 35분이 지나면 목록에 나타난다(`completeAfterMinutes`).
- 5분마다 세션을 정리한다(`upkeepEveryMinutes`). 요청이 없을 때 서버를 멈추는 곳에서는 `0`으로 두고 밖에서 `POST /v1/upkeep`을 부른다. [Cloud Run에 배포](docs/deploy-cloud-run.md)가 그렇게 한다.

### Google Cloud Storage에 저장

설정 파일의 `dataDir`을 지우고 `"bucket": "버킷 이름"`을 넣는다.

버킷은 서버와 같은 지역에, 녹화만 담는 용도로 새로 만든다.

```bash
gcloud storage buckets create gs://버킷 --location=지역 --uniform-bucket-level-access --public-access-prevention --soft-delete-duration=0
```

```bash
gcloud storage buckets add-iam-policy-binding gs://버킷 --member=serviceAccount:서버의_서비스_계정 --role=roles/storage.objectUser
```

- 새 버킷은 그 Google Cloud 프로젝트의 뷰어와 편집자에게도 녹화를 읽을 권한을 준다. 실제 녹화를 담기 전에 버킷의 권한 화면에서 `프로젝트 뷰어`와 `프로젝트 편집자`를 지운다.
- `--soft-delete-duration=0`을 빠뜨리면 지운 녹화가 7일 동안 복구 가능한 상태로 남는다.
- 서버가 `retentionDays`에 맞춰 지운다. 서버가 오래 꺼져 있어도 지워지게 하려면 가장 긴 `retentionDays`보다 2일 이상 긴 `age`로 버킷의 수명 주기 삭제 규칙을 더한다.
- Google Cloud에서는 서버가 도는 서비스 계정으로 로그인한다. 다른 곳에서는 [애플리케이션 기본 사용자 인증 정보](https://cloud.google.com/docs/authentication/application-default-credentials)를 쓴다.

### 다른 저장소

`ReplayStore`(`put`, `get`, `list`, `delete`)를 구현해 `createReplayServer`에 넘긴다.

## 관리자 API

`Authorization: Bearer <관리자 토큰>`이 필요하다. 프로젝트 목록과 보고서는 보고서 토큰으로도 읽는다.

| 요청 | 결과 |
| --- | --- |
| `GET /v1/projects` | 프로젝트 ID 목록 |
| `GET /v1/projects/{id}/sessions` | 세션 요약, 최신순. 봇은 뺀다 |
| `GET /v1/projects/{id}/sessions/{session}` | rrweb 이벤트 전체 |
| `DELETE /v1/projects/{id}/sessions/{session}` | 세션 삭제. 보고서에서도 그 세션의 순간을 뺀다 |
| `GET /v1/projects/{id}/reports` | 만들어 둔 보고서의 날짜, 최신순 |
| `GET /v1/projects/{id}/reports/{날짜}` | 하루 보고서. 아직 끝나지 않은 날은 지금까지의 기록으로 만든다 |

재생 화면은 링크로 열 수 있다. `/#project={id}&session={session}&at={밀리초 시각}`은 그 순간을, `/#project={id}&report={날짜}`는 보고서를 연다. 토큰은 링크에 넣지 않는다.

## 개발

```bash
npm test
```

설치된 Chrome으로 예제를 조작해, 비밀값이 서버에 하나도 도착하지 않는지까지 확인한다. rrweb 버전을 올릴 때 반드시 돌린다.

저장소 시험은 가짜 버킷을 쓴다. 실제 버킷으로도 돌리려면 시험용 버킷을 정한다. 시험이 만든 파일은 시험이 지운다.

```bash
REPLAY_TEST_BUCKET=시험용_버킷 npm test
```
