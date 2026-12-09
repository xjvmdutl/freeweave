# 시크릿

::: warning 일부 구현됨
1단계가 동작합니다: `secrets set / list / rm`, `${env.NAME}`의 키체인 조회, `up`의 값 출처 표시, 직접 적힌 시크릿 경고.
나머지는 설계이고, 다음 할 일은 맨 아래 단계 표에 있습니다.
:::

지금 스택의 시크릿은 네 군데에 흩어져 있습니다: 공급자 토큰(키체인), DB 비밀번호 같은 배포 결과(키체인),
`${env.NAME}`에 넣는 값(셸이나 `.env` 파일), 그리고 [mesh](./mesh.md)를 쓰면 서명 키입니다. 목표는 이 모두를 한 곳에서
넣고, 보고, 옮기고, 바꾸는 것입니다. 값은 OS 키체인과 각 공급자의 시크릿 저장소에만 둡니다.

## 원칙

1. **값은 키체인과 공급자의 시크릿 저장소 말고는 어디에도 쓰지 않습니다.** `state.json`, 로그, 계획 출력, 그래프,
   `.freeweave/` 어디에도요.
2. **값은 화면에 보이지 않는 입력이나 stdin으로만 받습니다.** 명령줄 인자로는 받지 않습니다(셸 기록에 남기 때문).
3. **MCP 도구는 이름은 나열할 수 있지만 값을 읽거나 넣을 수는 없습니다.** FreeWeave를 다루는 AI는 시크릿을 만지지 않습니다.
4. **모든 값은 공급자에 시크릿으로 넘깁니다** (비밀 env, Cloudflare에서는 `secret_text`). 지금과 같습니다.

## 값 넣기

```bash
freeweave secrets set STRIPE_KEY          # 화면에 보이지 않는 입력, 또는 --stdin
freeweave secrets list                    # 이름, 종류, 쓰이는 곳만; 값은 절대 안 보여 줌
freeweave secrets rm STRIPE_KEY
```

참조는 지금처럼 `STRIPE_KEY: ${env.STRIPE_KEY}`이고, 이 순서로 찾습니다:

1. `up`을 실행하는 환경: CI와 일회성 덮어쓰기용;
2. 키체인 (`freeweave secrets set`);
3. `stack.yaml` 옆의 `.env`.

오래된 파일이 일부러 넣은 값을 가리지 않도록 키체인이 `.env`보다 앞섭니다. 셸이 가장 우선이라 다른 프로젝트에서 남은
변수가 값을 가릴 수도 있으므로, `up`은 각 값을 어디서 가져왔는지 보여 줍니다(값은 보여 주지 않음):

```
STRIPE_KEY      keychain
SENTRY_DSN      .env
```

키체인은 항목을 나열할 수 없어서, `state.json`에 이 프로젝트에 넣은 시크릿의 **이름**을 기록합니다.

`up`은 `stack.yaml`에 직접 적힌 값이 시크릿처럼 보이면(`sk_live_…`, `ghp_…`, 긴 무작위 문자열) 경고도 합니다. 그대로
두면 Git에 올라갑니다.

## 마스터 키

프로젝트마다 무작위 256비트 마스터 키가 키체인(`master:<project>`)에 하나 있고, 처음 필요할 때 만들어집니다. mesh 키를
여기서 파생하고, 아래의 시크릿 지문도 이 키로 만듭니다. 다른 곳에서 배포할 때 옮겨야 하는 비밀은 이것 하나입니다.

## 한 목록

`freeweave secrets list`:

| 종류 | 예 | 값이 있는 곳 | 볼 수 있는 쪽 |
| --- | --- | --- | --- |
| user | `STRIPE_KEY` | 키체인 `secret:<project>/<NAME>` | env에서 참조하는 컴포넌트 |
| output | `db.password` | 키체인 `output:<project>/<component>` | 거기에 연결된 컴포넌트 |
| mesh | `web>api` (epoch 1) | 마스터 키에서 파생, 저장하지 않음 | 그 부르는 쪽과 받는 쪽 |
| master | `master` | 키체인 `master:<project>` | FreeWeave만, 배포되지 않음 |
| 공급자 토큰 | `render` | 키체인 (`freeweave keys`) | FreeWeave만, 배포되지 않음 |

각 항목마다 어느 컴포넌트에 배포했는지, 그 컴포넌트가 **현재** 값을 갖고 있는지도 보여 줍니다. 값을 보관하지 않고 이를
알기 위해, `state.json`에 컴포넌트와 시크릿마다 `HMAC-SHA256(master, value)`를 둡니다. 무작위 키라면 일반 해시로도
되지만, 짧은 비밀번호는 해시에서 추측할 수 있습니다. HMAC은 마스터 키 없이는 확인할 수 없습니다.

## CI와 다른 컴퓨터

키체인은 한 컴퓨터에만 있지만, `up`은 GitHub Actions나 동료의 노트북에서 돌 수도 있습니다. 지금은 그런 곳에서 공급자
토큰은 `FREEWEAVE_<PROVIDER>_TOKEN`으로 받을 수 있지만, 배포 결과(DB 비밀번호)는 키체인에만 저장할 수 있어서 CI가 DB를
만들 수 없습니다.

```bash
freeweave secrets export | gh secret set FREEWEAVE_SECRETS   # 파이프로 넘김, 화면에 안 나옴
freeweave secrets import < bundle                            # 다른 컴퓨터에서
```

`export`는 프로젝트의 마스터 키, user 시크릿, 배포 결과를 묶음 하나로 씁니다. 키체인이 없으면 `up`은
`FREEWEAVE_SECRETS`를 읽습니다. 거기서 새로 생기는 시크릿(새 DB의 비밀번호 등)은 안전하게 둘 곳이 없으므로(출력하면 작업
로그에 남음), 키체인이 없으면 `up`은 상태를 가진 컴포넌트를 만들지 않습니다. 로컬에서 한 번 만들고 다시 내보내면, 그
뒤로는 CI가 코드를 다시 배포합니다.

## 바꾸기

새 값을 넣으면 그 값을 쓰는 모든 컴포넌트의 env가 바뀌므로, 다음 `up`이 정확히 그 컴포넌트들만 다시 배포합니다(바뀌지
않은 코드는 원래대로 건너뜀). 옛 값을 무효로 만드는 것은 그 값을 발급한 서비스(예: Stripe 대시보드)에서 합니다. mesh
키는 `freeweave mesh rotate`로 두 단계에 걸쳐 바꾸므로, 부르는 쪽과 받는 쪽이 어긋나지 않습니다. DB 비밀번호는 공급자가
바꾸고, `up`이 새 값을 가져옵니다.

## 열린 질문

- 환경(한 프로젝트 안의 dev와 prod)은 아직 FreeWeave에 없는 개념입니다. 생기기 전까지는 프로젝트를 둘로 나눠 쓰세요.
- 묶음을 복사하는 것 이상의 팀 공유(공급자의 시크릿 매니저를 저장소로 쓰기)는 지금 범위 밖입니다.

## 단계

| 단계 | 내용 |
| --- | --- |
| 1 (완료) | 마스터 키; user 시크릿용 `secrets set / list / rm`; `${env.NAME}`의 키체인 조회; `up`의 출처 표시; 직접 적힌 시크릿 경고 |
| 2 | CI용 `export` / `import`와 `FREEWEAVE_SECRETS`; `list`에 배포 결과, mesh 키, 각 컴포넌트가 현재 값을 가졌는지 표시 |
