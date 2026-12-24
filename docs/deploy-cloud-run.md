# Cloud Run에 배포

수집 서버를 Google Cloud Run에 올리는 순서다. 2026년 12월 24일에 이 순서로 배포해, 예제 앱의 녹화가 버킷에 도착하고 예약대로 정리되는 것까지 확인했다.

## 구성

| 부분 | 쓰는 것 | 이유 |
| --- | --- | --- |
| 서버 | Cloud Run 1대, 요청이 있을 때만 과금 | 계속 켜 두면 월 $58쯤 든다 |
| 정리 | Cloud Scheduler가 10분마다 `POST /v1/upkeep` | 요청이 없을 때는 서버가 멈춰 스스로 정리할 수 없다 |
| 저장 | Cloud Storage 버킷 | [README](../README.md#google-cloud-storage에-저장) |
| 설정과 관리자 토큰 | Secret Manager | 이미지와 저장소에 넣지 않는다 |

서버는 인터넷에 공개된다. 보내기는 공개 키와 허용 주소로, 읽기와 삭제는 관리자 토큰으로 제한한다. `/v1/upkeep`은 누구나 부를 수 있지만 알려 주는 것이 없고, 1분에 한 번만 일한다.

## 처음 한 번

Google Cloud 콘솔의 Cloud Shell에서, 이 저장소의 루트에서 실행한다.

```bash
PROJECT=프로젝트_ID REGION=버킷과_같은_지역 BUCKET=버킷
SA=replay-server@$PROJECT.iam.gserviceaccount.com
gcloud config set project $PROJECT
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com cloudscheduler.googleapis.com
```

### 1. 설정

`replay.config.json`. 앞의 세 줄은 Cloud Run에 맞춘 값이므로 그대로 둔다. `timeZone`은 보고서의 하루를 나누는 시간대다.

```json
{
  "host": "0.0.0.0",
  "port": 8080,
  "upkeepEveryMinutes": 0,
  "timeZone": "Asia/Tokyo",
  "bucket": "버킷",
  "projects": [
    {
      "id": "my-app",
      "key": "16자 이상의 임의 문자열",
      "origins": ["https://example.com"],
      "retentionDays": 30,
      "maxBytesPerDay": 200000000
    }
  ]
}
```

앱의 프로젝트는 `"origins": [], "nativeApp": true`로 적는다. 이 항목을 모르는 옛 서버에 설정을 먼저 올리면 서버가 뜨지 않으므로, 서버부터 배포한다.

`maxBytesPerDay`는 공개 키를 남용당했을 때의 저장 비용을 막는다. 작은 기록도 4KB로 세므로, 200MB면 하루에 약 5만 번까지 받는다.

### 2. 서버 계정과 비밀

서버 전용 계정에 버킷과 비밀 두 개만 열어 준다. 토큰은 화면에 나오지 않으며, Secret Manager 화면에서 볼 수 있다.

```bash
gcloud iam service-accounts create replay-server
gcloud storage buckets add-iam-policy-binding gs://$BUCKET --member=serviceAccount:$SA --role=roles/storage.objectUser
openssl rand -base64 33 | tr -d '\n' | gcloud secrets create replay-admin-token --data-file=-
gcloud secrets create replay-config --data-file=replay.config.json
for SECRET in replay-admin-token replay-config; do
  gcloud secrets add-iam-policy-binding $SECRET --member=serviceAccount:$SA --role=roles/secretmanager.secretAccessor
done
```

프로젝트의 뷰어와 편집자가 녹화를 읽지 못하게 한다.

```bash
for GRANT in projectViewer/legacyBucketReader projectViewer/legacyObjectReader projectEditor/legacyBucketOwner projectEditor/legacyObjectOwner; do
  gcloud storage buckets remove-iam-policy-binding gs://$BUCKET --member=${GRANT%/*}:$PROJECT --role=roles/storage.${GRANT#*/}
done
```

### 3. 접속 기록 끄기

Cloud Run은 요청마다 IP 주소와 세션 ID가 든 주소를 함께 남긴다. 누구의 세션인지 알 수 있게 되므로, 서버를 열기 전에 끈다. 서버가 스스로 남기는 오류는 계속 보인다. 적용에 몇 분 걸리므로, 실제 사용자를 연결하기 전에 새 접속이 기록되지 않는지 확인한다.

```bash
gcloud logging sinks update _Default --add-exclusion=name=replay-server-requests,filter='resource.type="cloud_run_revision" AND resource.labels.service_name="replay-server" AND log_id("run.googleapis.com/requests")'
```

### 4. 서버

```bash
gcloud run deploy replay-server --source=. --region=$REGION --service-account=$SA \
  --cpu=1 --memory=2Gi --max=1 --cpu-throttling --no-invoker-iam-check \
  --set-secrets=REPLAY_ADMIN_TOKEN=replay-admin-token:1,/config/replay.config.json=replay-config:1
```

`--memory`를 바꾸면 `Dockerfile`의 `--max-old-space-size`도 바꾼다.

### 5. 정리 예약

```bash
URL=$(gcloud run services describe replay-server --region=$REGION --format='value(status.url)')
gcloud scheduler jobs create http replay-upkeep --location=$REGION --schedule='*/10 * * * *' --uri=$URL/v1/upkeep --http-method=POST --attempt-deadline=300s
```

### 6. 확인

- `$URL/health`가 `ok`라고 답한다.
- `gcloud scheduler jobs run replay-upkeep --location=$REGION` 뒤에 Cloud Scheduler 화면의 마지막 실행이 성공이다.
- `$URL`을 열고 관리자 토큰을 넣으면 프로젝트가 보인다.
- 테스트 계정으로 녹화하고 45분 안에 목록에 나타난다.

## 바꿀 때

새 코드는 4번을 다시 실행한다. 이때 비밀의 번호는 지금 쓰는 번호로 적는다.

설정이나 토큰은 새 버전을 만들고 서버에 그 번호를 알린다. 설정이 틀리면 새 서버가 뜨지 않고 이전 서버가 계속 받는다.

```bash
gcloud secrets versions add replay-config --data-file=replay.config.json
gcloud run services update replay-server --region=$REGION --update-secrets=/config/replay.config.json=replay-config:2
```

### 보고서 토큰

[매일 새벽 분석](nightly-analysis.md)을 하는 AI에게 줄 토큰이다. 보고서만 읽을 수 있다.

```bash
openssl rand -base64 33 | tr -d '\n' | gcloud secrets create replay-report-token --data-file=-
gcloud secrets add-iam-policy-binding replay-report-token --member=serviceAccount:$SA --role=roles/secretmanager.secretAccessor
gcloud run services update replay-server --region=$REGION --update-secrets=REPLAY_REPORT_TOKEN=replay-report-token:1
```

## 비용

2026년 12월 공식 요금, 오사카 기준이다. 무료 사용량은 결제 계정의 다른 서비스와 나눠 쓰므로 빼지 않았다.

| 하루 세션 | 월 예상 |
| --- | --- |
| 10 | 약 $1 |
| 100 | 약 $3 |
| 1,000 | 약 $24 |

한 세션은 5분, 5초마다 한 번 전송(요청당 0.2초), 저장 1MB에 30일 보관으로 계산했다. 비용의 대부분은 요청을 처리하는 시간과 버킷에 쓰는 횟수다. 배포한 서버에서 예제 앱의 전송은 0.1초가 걸리지 않았다. 실제 사용자의 값으로 다시 계산해야 한다.

서버가 1대라 처리 시간 요금은 한 달 내내 바빠도 $76쯤에서 멈춘다. 요청 수(100만 건에 $0.40) 요금에는 상한이 없으므로 결제 화면에서 예산 알림을 켠다.

요금표: [Cloud Run](https://cloud.google.com/run/pricing), [Cloud Storage](https://cloud.google.com/storage/pricing), [Cloud Scheduler](https://cloud.google.com/scheduler/pricing), [Secret Manager](https://cloud.google.com/secret-manager/pricing)
