# 빠르게 시작하기

FreeWeave는 CLI입니다. Node.js 20 이상이 필요합니다.

```bash
npx freeweave --help
```

## 1. 앱 구성 적기

리포지토리에서:

```bash
npx freeweave init
```

약관 안내를 보여 준 뒤 `stack.yaml`을 씁니다. 앱을 알아보면 코드에서 초안을 만들고([`detect`](./commands#detect)),
판단마다 주석을 답니다. 못 알아보면 템플릿을 씁니다. 고치는 법은 [stack.yaml](./stack-yaml)에 있습니다.

## 2. 서비스마다 키 하나 등록

```bash
freeweave keys add cloudflare
freeweave keys add neon
```

키는 서비스에 실제로 확인한 뒤 OS 키체인(macOS 키체인, Windows 자격 증명 관리자, Linux Secret Service)에 저장합니다.
같은 서비스의 두 번째 계정은 거부합니다. 어떤 토큰을 어떤 권한으로 만들지는 [어댑터 페이지](/ko/adapters/)에 있습니다.
CI에서는 `FREEWEAVE_<PROVIDER>_TOKEN` 환경 변수를 씁니다.

## 3. 계획 보기

```bash
freeweave status          # 서비스별 실시간 사용량
freeweave plan --live -v  # 컴포넌트마다 어디로 가는지와 이유
```

## 4. 배포

```bash
freeweave up
```

계획과 만들거나 다시 배포할 리소스 목록을 보여 주고, 확인을 받은 뒤에만 실행합니다. 바꾼 뒤 다시 실행하면
DB·스토리지는 그대로 두고 코드만 다시 배포합니다.

과금할 수 있는 서비스(Cloud Run, B2)에는 `up`이 먼저 [과금 방지 장치](./spend-guards.md)를 요구합니다. 킬 스위치가 달린 예산이나
$0 상한입니다. 무엇이 없는지는 `freeweave guard`가 보여 줍니다.

## 5. 한도 지키기

```bash
freeweave watch --webhook https://discord.com/api/webhooks/...
freeweave graph --live --open
```

## 예제로 해 보기

빌드 단계 없는 Cloudflare 전용 예제(정적 페이지, Worker, D1, R2)가 있습니다.

```bash
git clone https://github.com/xjvmdutl/freeweave && cd freeweave/examples/cloudflare-edge
npx freeweave init --accept-tos
npx freeweave keys add cloudflare
npx freeweave up
```
