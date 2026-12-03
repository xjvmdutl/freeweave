import type { AdapterMeta, ProviderAdapter } from "./types.js";

export class NotImplementedError extends Error {
  constructor(provider: string, method: string) {
    super(`${provider}.${method}() is not implemented yet — contributions welcome!`);
    this.name = "NotImplementedError";
  }
}

/**
 * An adapter that only carries metadata. The planner can already use it;
 * verify/quota/deploy throw until someone implements them.
 */
export function createStubAdapter(meta: AdapterMeta): ProviderAdapter {
  const todo = (method: string) => () => {
    throw new NotImplementedError(meta.id, method);
  };
  return {
    meta,
    implemented: { verify: false, quota: false, deploy: [] },
    verify: async () => todo("verify")(),
    quota: async () => todo("quota")(),
    deploy: async () => todo("deploy")(),
    destroy: async () => todo("destroy")(),
  };
}
