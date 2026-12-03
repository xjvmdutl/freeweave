import cloudflare from "@freeweave/adapter-cloudflare";
import neon from "@freeweave/adapter-neon";
import supabase from "@freeweave/adapter-supabase";
import vercel from "@freeweave/adapter-vercel";
import type { ProviderAdapter } from "@freeweave/core";

/** Built-in adapters. Community adapters will be discovered from node_modules in v1. */
export const adapters: readonly ProviderAdapter[] = [cloudflare, neon, supabase, vercel];

export const metas = adapters.map((a) => a.meta);
