# 과금 방지 장치

무료 플랜 대부분은 과금할 수 없습니다. 한도를 넘으면 거부하거나 멈추거나 느려질 뿐입니다. 몇몇은 결제 수단이 있어야 하고,
그러면 무료 등급을 넘는 만큼 청구됩니다. FreeWeave는 계획할 때 한도 안에 두지만, 갑작스러운 트래픽, 바뀐 설정, 바뀐 요금제
때문에 청구서가 나올 수 있습니다. 그래서 과금할 수 있는 서비스에는 `up`이 먼저 **과금 방지 장치**를 요구합니다. 서비스 쪽에서
요금을 멈추거나 상한을 거는 장치입니다.

| 서비스 | 과금할 수 있는 이유 | 장치 | FreeWeave가 하는 일 |
| --- | --- | --- | --- |
| Google Cloud Run | 결제 계정이 필수 | 결제 계정 예산이 Pub/Sub로 알림을 보내고, 거기 구독한 킬 스위치가 프로젝트의 결제를 끊음 | 예산과 토픽을 만들고, 둘 다와 구독자가 있는지 확인. 서비스가 모두 최소 0, 최대 1, 요청 중에만 CPU인지도 확인 |
| Backblaze B2 | 카드가 등록돼 있을 수 있음 | Caps & Alerts: 일일 상한을 모두 $0 | 확인 못 함(API 없음): 단계를 출력하고 사용자가 확인 |

나머지 어댑터는 무료 플랜에서 과금할 수 없어 장치가 필요 없습니다.

::: warning 결제 데이터는 늦게 옵니다
서비스는 사용하고 몇 시간 뒤에야 예산과 상한에 비용을 반영합니다. 킬 스위치는 그 늦은 데이터로 동작하므로 뜻밖의 청구를
**줄일** 뿐, 정확히 0을 약속하지 못합니다. 예산은 작게 두고, 장치는 계획이 아니라 안전망으로 생각하세요.
:::

## 확인

```bash
freeweave guard            # 등록한 서비스 중 과금할 수 있는 것 전부
freeweave guard cloudrun   # 서비스 하나
```

장치마다 **in place**(있음), **MISSING**(서비스가 없다고 함), **can't check**(권한이나 API가 없음) 중 하나이고, 있음이 아니면
고칠 단계가 뒤따릅니다. `plan --live`와 `doctor`도 같은 내용을 보여 주고, `--live` 없는 `plan`은 과금할 수 있는 서비스 이름만
알려 줍니다. 장치가 없는 동안 종료 코드는 1입니다.

## 만들기

```bash
freeweave guard setup cloudrun    # Google API로 만들 수 있는 것을 만들고 확인
```

먼저 물어봅니다(`--yes`면 묻지 않음). Cloud Run에서는 키의 프로젝트에 Budget API와 Pub/Sub API를 켜고, 토픽
`freeweave-billing`과 결제 계정 전체(무료 등급이 결제 계정 단위라서)에 걸친 예산 **FreeWeave spend guard**를 만듭니다. 금액은
계정 통화로 1, 결제 관리자에게 1%, 50%, 100%에서 메일, 알림은 그 토픽으로 갑니다. 이미 이 프로젝트를 포함하고 토픽으로 알림을
보내는 예산이 있으면 그대로 둡니다. 모두 무료입니다. 키에는 결제 계정의 Billing Account Costs Manager
(`roles/billing.costsManager`)와 프로젝트의 Pub/Sub Admin이 필요하고, 없으면 `guard`가 그렇다고 알리고 `gcloud` 명령을 출력합니다.

킬 스위치는 FreeWeave가 만들지 않는 유일한 부분입니다. 예산 알림을 받아 비용이 예산을 넘으면 프로젝트의 결제를 끊는 코드이고,
그럴 권한을 따로 가지고 돌아야 합니다. Google 가이드
[Disable billing usage with notifications](https://cloud.google.com/billing/docs/how-to/disable-billing-with-notifications)를
따라 `projects/<project>/topics/freeweave-billing`에 구독시키고, 그 서비스 계정에 프로젝트의 Project Billing Manager
(`roles/billing.projectManager`)를 주세요. 푸시 구독 뒤의 Cloudflare Worker처럼 어떤 구독자든 됩니다. FreeWeave는 무언가 구독해
있는지만 확인하고 그 코드가 무엇을 하는지는 볼 수 없으니, 한 번은 직접 시험해 보세요.

결제를 끊으면 Cloud Run을 포함해 프로젝트의 유료 서비스가 다시 연결할 때까지 모두 멈춥니다. 그게 목적입니다.

## 직접 확인

B2의 Caps & Alerts는 API가 없어 FreeWeave가 볼 수 없습니다.

1. https://secure.backblaze.com 에 로그인해 **Caps & Alerts**를 엽니다.
2. 스토리지, 다운로드 대역폭, Class B·Class C 트랜잭션의 일일 상한을 $0으로 두고 저장합니다.
3. 기록합니다: `freeweave guard confirm b2`.

`confirm`은 날짜와 계정 id를 `.freeweave/state.json`에 씁니다(토큰은 안 씀). 그 계정에만, 그리고 장치를 확인할 수 없는 동안에만
통합니다. 서비스가 장치가 없다고 하면 확인은 무시됩니다. 키가 예산을 읽지 못하지만 Cloud Run 장치를 직접 만든 경우에도 같이 씁니다.

## up이 거부할 때

`up`은 배포하려는 모든 서비스의 장치를 `--offline`에서도 확인합니다. 하나라도 없으면 아무것도 배포하지 않고 단계를 출력합니다.
요금을 막는 것이 없다는 걸 알고도 배포하려면 서비스를 지정하세요.

```bash
freeweave up --allow-unguarded b2
```

MCP `freeweave_up` 도구에는 이 옵션이 없습니다. 그 결정은 사용자만 CLI에서 할 수 있습니다.
