import cloudflare from "@freeweave/adapter-cloudflare";
import neon from "@freeweave/adapter-neon";
import supabase from "@freeweave/adapter-supabase";
import vercel from "@freeweave/adapter-vercel";
import type { ProviderAdapter } from "@freeweave/core";

/** Built-in adapters. Community adapters (freeweave-adapter-*) are added at startup by loadAdapters(). */
export const builtInAdapters: readonly ProviderAdapter[] = [cloudflare, neon, supabase, vercel];
