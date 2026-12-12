# 시크릿

::: warning 일부 구현됨
`secrets set / list / rm / export / import`, `${env.NAME}`의 키체인 조회, CI용 `FREEWEAVE_SECRETS`, `up`의 값 출처 표시,
직접 적힌 시크릿 경고가 동작합니다. 컴포넌트별 "현재 값" 확인은 아직 설계이고, 다음 할 일은 맨 아래 단계 표에 있습니다.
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

키체인은 한 컴퓨터에만 있지만, `up`은 GitHub Actions나 다른 노트북에서 돌 수도 있습니다. `secrets export`는 프로젝트의
키체인에 있는 모든 것(공급자 토큰, user 시크릿, DB 비밀번호 같은 배포 결과, 마스터 키)과 `state.json`(시크릿은 없지만 무엇을
배포했는지 담김)을 암호화된 묶음 하나로 씁니다.

```bash
freeweave secrets export | gh secret set FREEWEAVE_SECRETS   # 파이프로 넘김, 화면에 안 나옴
freeweave secrets export -o bundle.txt                       # 나만 읽을 수 있는 파일
freeweave secrets import bundle.txt                          # 다른 컴퓨터에서
```

- **패스프레이즈로 암호화.** 화면에 안 보이게 두 번 입력하거나 `FREEWEAVE_SECRETS_PASSPHRASE`를 설정합니다. 12자
  이상입니다. scrypt(N = 2^17)로 키를 만들고 AES-256-GCM으로 묶으므로, 패스프레이즈가 틀리거나 묶음이 바뀌면 거부되고
  일부만 읽히는 일은 없습니다. 묶음은 한 줄이라 GitHub 시크릿에 들어갑니다.
- **터미널에는 절대 안 나옴.** stdout이 터미널이면 `export`는 묶음을 출력하지 않습니다. 파이프로 넘기거나 `-o`를 쓰세요.
  `-o`는 나만 읽을 수 있게 파일을 쓰고, 이미 있는 파일은 덮어쓰지 않습니다.
- **`--no-tokens`**는 공급자 토큰을 뺍니다. CI가 토큰을 `FREEWEAVE_<PROVIDER>_TOKEN`으로 받을 때 씁니다.
- **`import`**는 값을 이 컴퓨터의 키체인에 넣습니다. 상태가 없는 디렉터리는 묶음의 `state.json`을 받고, 이미 배포한
  디렉터리는 자기 것을 유지합니다. 디렉터리가 이미 쓰는 것과 다른 계정의 공급자 토큰은 건너뜁니다(공급자당 계정 하나).
  다른 프로젝트의 묶음은 거부합니다.

### GitHub Actions에서 배포하기

`FREEWEAVE_SECRETS`가 설정되면 모든 명령이 키체인 대신 이 묶음을 `FREEWEAVE_SECRETS_PASSPHRASE`로 열어 읽습니다.
`.freeweave/state.json`이 없는 체크아웃은 묶음의 것을 받습니다. 실행 중에 쓴 것은 실행이 끝나면 남지 않으므로:

- `up`은 코드를 다시 배포하지만, **데이터베이스, 버킷, 큐, 관측 컴포넌트는 만들지 않습니다.** 새 비밀번호를 안전하게 둘
  곳이 없기 때문입니다(출력하면 작업 로그에 남음). 내 컴퓨터에서 한 번 만들고 다시 내보내세요.
- 스택에 internal 백엔드가 있는데 묶음에 마스터 키가 없으면 `up`은 거부합니다.
- `relocate`는 거부합니다. 새 사본의 시크릿을 잃기 때문입니다.
- 그래도 실행 중에 시크릿이 바뀌면(공급자가 다시 배포할 때 새 비밀번호를 주는 경우) `up`이 마지막에 그 이름을 알려 줍니다.
  내 컴퓨터에서 `up`을 돌리고 다시 내보내세요.

```yaml
# .github/workflows/deploy.yml
on:
  push: { branches: [main] }
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm ci && npm run build
      - run: npx freeweave up --yes
        env:
          FREEWEAVE_SECRETS: ${{ secrets.FREEWEAVE_SECRETS }}
          FREEWEAVE_SECRETS_PASSPHRASE: ${{ secrets.FREEWEAVE_SECRETS_PASSPHRASE }}
```

매 실행은 내보낸 `state.json`에서 시작하므로, 로컬에서 `up`이 무언가를 만들었다면 다시 내보내세요.

### 사용자를 로그아웃시키는 값

`secrets list`에는 **if regenerated** 열이 있습니다. `JWT_SECRET`, `SESSION_KEY`, `COOKIE_SECRET` 같은 이름은
"signs users out", `ENCRYPTION_KEY`는 "data encrypted with it can't be read"로 표시됩니다. 이름으로 추측한 것이지만,
새 컴퓨터에서 새로 만들지 말고 `export`로 옮겨야 하는 값들입니다. 이 컴퓨터에 있으면 배포 결과와 마스터 키도 함께
보여 줍니다.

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
| 2 (완료) | CI용 `export` / `import`와 `FREEWEAVE_SECRETS`; `list`에 배포 결과, 마스터 키, 값을 새로 만들면 깨지는 것 표시 |
| 3 | `list`에 각 컴포넌트가 현재 값을 가졌는지 표시 (`state.json`의 HMAC 지문) |
