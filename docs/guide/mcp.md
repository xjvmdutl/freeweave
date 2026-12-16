# Claude Code (MCP)

```bash
claude mcp add freeweave -- npx -y freeweave mcp
```

`freeweave mcp` serves these tools over stdio, in the directory it starts in:

| Tool | Changes anything? |
| --- | --- |
| `freeweave_detect` | No: returns a `stack.yaml` draft for the agent to refine from the code |
| `freeweave_keys_setup` | No: prints how to create a provider token and register it with `freeweave keys add` |
| `freeweave_plan` | No |
| `freeweave_status` | No |
| `freeweave_doctor` | No |
| `freeweave_up` | Only with `confirm: true`. Without it, it returns the preview |

Tokens come from the keychain as usual; the tools never see them. Because `freeweave_up` only previews until it is
called again with `confirm: true`, the agent has to show you what it will create first.
