# 어댑터 만들기

어댑터는 FreeWeave에 서비스 하나를 가르칩니다. `meta`(한도와 약관 판정)와 메서드 네 개를 가진 객체입니다.
타입은 [`@freeweave/core`](https://www.npmjs.com/package/@freeweave/core)에서 가져옵니다(`npm i -D @freeweave/core`).

```ts
import type { ProviderAdapter } from "@freeweave/core";

const adapter: ProviderAdapter = {
  meta: { id: "turso", displayName: "Turso", network: "turso", layers: ["database"], engines: ["sqlite"], /* … */ },
  implemented: { verify: true, quota: true, deploy: [] },
  async verify(cred) { /* { provider, accountId } — 실제 계정 id */ },
  async quota(cred) { /* QuotaSnapshot */ },
  async deploy(input, cred) { /* { resourceId, outputs, secrets } */ },
  async destroy(resource, cred) {},
};
export default adapter;
```

## 배포하는 두 가지 방법

- **이 리포 안에**, `packages/adapters/<id>`로. `packages/adapters/neon`을 복사해서 시작하세요.
- **직접 npm 패키지로**, 이름은 `freeweave-adapter-<id>`(또는 `@scope/freeweave-adapter-<id>`). default export가 어댑터인 ES
  모듈이면 됩니다. 사용자가 프로젝트 `package.json`에 넣으면 CLI가 시작할 때 불러옵니다. 어댑터는 사용자 토큰으로 동작하므로
  거기 적힌 패키지만 불러옵니다.

## 지켜야 할 것

- `meta.quotas`: 한 레이어만 쓰는 쿼터는 `layers`, 리소스별 상한은 `scope: "resource"`, 초기화 주기는 `period`, 존재만으로
  쓰는 쿼터는 `perComponent`.
- `meta.freeTier`(선택): 무료 플랜이 실행 중인 컴포넌트에 주는 영향을 서비스 문서에서 옮겨 적습니다. 0개로 축소되면
  `idleStopMinutes`(서비스가 깨어나는 시간을 밝히면 `wakeSeconds`, 앱 자체 시작 시간이 포함되면 `appStartOnWake`), 요청
  사이에 CPU가 제한되면 `cpuOnlyDuringRequests`, 오래 안 쓰면 일시 정지되면 `pausedAfterIdleDays`, 그리고 `instance`(vCPU,
  GiB, `billed: "requests"` 또는 `"uptime"`, 실행 시간이 들어가는 쿼터 키)를 적으면 `plan`이 스케줄 호출 비용을 계산하고
  `watch`가 그 쿼터를 보여 줍니다. 근거 문장은 주석으로 인용하세요.
- `meta.tos`: 약관을 읽고 근거 조항을 주석으로 링크하세요. 메인테이너가 검토하기 전까지 `reviewedAt: null`로 두면 CLI가
  비상업용·수동 이전 전용으로 취급합니다.
- `verify`는 서비스의 실제 계정 id를 돌려줘야 합니다. 계정 1개 규칙이 여기에 기댑니다.
- 비밀번호와 접속 문자열은 `outputs`가 아니라 `secrets`에.
- `exists(resource, cred)`는 선택입니다: 배포한 리소스가 아직 있는지. 서비스가 없다고 답할 때(404)만 `false`를 돌려주고
  그 밖의 오류는 던지세요. `up`은 `false`를 받으면 코드를 다시 배포합니다.
- `discover(cred)`는 선택이며 `freeweave adopt`용입니다: 계정에 이미 있는 것을 `{ resources, warnings }`로 돌려줍니다.
  각 리소스에는 `deploy()`가 돌려줬을 `resourceId`와 `outputs`(공개 값만), `layer`, 그리고 API가 돌려주지 않는
  비밀 값(연결 문자열)을 위한 `secretOutputs`를 담습니다. `adopt`가 그 값을 사용자에게 묻습니다. 반드시 읽기 전용이어야
  하며 기본값조차 만들지 않습니다(Cloudflare workers.dev 서브도메인은 읽기만 함). 토큰이 못 읽는 부분은 실패 대신 `warnings`에 넣습니다.
- `setup(options)`은 선택입니다: `keys add <id> --setup`이 보여 줄 토큰 만드는 법. `{ steps, script? }`를 돌려주고,
  네트워크를 쓰면 안 됩니다. 없으면 CLI가 어댑터 페이지를 알려 줍니다.
- `preflight(cred, components)`는 선택입니다: `up`이 무언가 만들기 전에, 키가 `components` 배포와 사용량 읽기에 필요한 일을
  할 수 있는지 읽기 전용으로 확인합니다. 빠진 권한마다 줘야 할 정확한 역할이나 범위와 `impact`(`"deploy"`면 `up`이 멈추고
  `"usage"`면 경고), 사용자가 실행할 `fix` 명령을 돌려주세요. 둘 다 `packages/adapters/cloudrun/src/permissions.ts`처럼
  호출이 쓰는 권한 표 하나에서 뽑으면, 설정이 코드에 필요한 것보다 더 주지 않습니다.
- `meta.spend`는 계정에 과금할 수 있는 서비스(결제 수단이 필수거나 등록돼 있을 수 있고, 무료 등급을 넘으면 청구)를 위한
  것입니다: `{ canCharge: true, guard, manualSteps }`. 그러면 `up`은 장치가 생기기 전까지 그 서비스에 배포하지 않습니다
  ([과금 방지 장치](./spend-guards.md)). 서비스에 장치를 보여 주는 API가 있으면 선택 메서드 `spendGuard(cred)`(읽기 전용:
  `present`, `missing`, `unknown`과 설명·단계)를, 만드는 API가 문서화돼 있으면 `setupSpendGuard(cred, log)`를 구현하세요. 없으면
  장치는 unknown으로 보고 사용자가 `manualSteps`를 따릅니다. 과금할 수 없는 플랜이면 `meta.spend`를 빼세요.
- `domain(resource, hostname, cred)`은 선택이며 stack.yaml의 `domain:`에 쓰입니다: 아직 연결되지 않았으면 호스트 이름을
  연결하고 `{ hostname, status: "active" | "pending", records, detail }`을 돌려주세요. `records`는 사용자가 추가해야 할 DNS
  레코드입니다(서비스가 DNS를 직접 관리하면 빈 배열). `up`이 인증서를 기다리며 다시 부르므로 여러 번 불러도 같아야 합니다.
  처리하는 레이어를 `meta.customDomains`에 적으세요. 없는 어댑터에는 planner가 도메인 있는 컴포넌트를 두지 않습니다.
- 가짜 `fetch`로 테스트하고, `FREEWEAVE_<PROVIDER>_TOKEN`이 있을 때 실제 API로 도는 `contract.test.ts`도 넣으세요.

만들어 줬으면 하는 어댑터는 [`adapter`](https://github.com/xjvmdutl/freeweave/issues?q=is%3Aopen+label%3Aadapter) 라벨 이슈에 있습니다.
자세한 단계는 [CONTRIBUTING.md](https://github.com/xjvmdutl/freeweave/blob/main/CONTRIBUTING.md)에 있습니다.
