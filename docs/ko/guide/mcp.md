# Claude Code (MCP)

```bash
claude mcp add freeweave -- npx -y freeweave mcp
```

`freeweave mcp`는 실행한 디렉터리 기준으로 아래 도구를 stdio로 제공합니다.

| 도구 | 바꾸는 게 있나 |
| --- | --- |
| `freeweave_detect` | 없음. 에이전트가 코드를 보고 다듬을 `stack.yaml` 초안을 돌려줌 |
| `freeweave_keys_setup` | 없음. 프로바이더 토큰 발급 방법과 `freeweave keys add` 등록 안내를 돌려줌 |
| `freeweave_plan` | 없음 |
| `freeweave_status` | 없음 |
| `freeweave_doctor` | 없음 |
| `freeweave_up` | `confirm: true`일 때만. 없으면 미리보기만 돌려줌 |

토큰은 평소처럼 키체인에서 읽고 도구에는 넘기지 않습니다. `freeweave_up`은 `confirm: true`로 다시 부르기 전까지 미리보기만 주므로,
에이전트는 무엇을 만들지 먼저 보여 줘야 합니다.
