# @freeweave/core

The engine behind [FreeWeave](https://github.com/xjvmdutl/freeweave): the `stack.yaml` schema, terms-of-service
guards, planner, wiring and quota forecast.

Most people want the CLI instead: `npx freeweave`.

## Writing an adapter

This package carries the `ProviderAdapter` type that community adapters implement:

```sh
npm i -D @freeweave/core
```

```ts
import type { ProviderAdapter } from "@freeweave/core";

const adapter: ProviderAdapter = {
  meta: { id: "example", displayName: "Example" /* … */ },
  // verify, quota, deploy, destroy
};
export default adapter;
```

Publish it as `freeweave-adapter-<id>` and see the
[adapter guide](https://xjvmdutl.github.io/freeweave/guide/writing-an-adapter) for the rules.

Versions follow the `freeweave` CLI.
