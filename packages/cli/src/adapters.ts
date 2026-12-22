import atlas from "@freeweave/adapter-atlas";
import brevo from "@freeweave/adapter-brevo";
import cloudflare from "@freeweave/adapter-cloudflare";
import cloudrun from "@freeweave/adapter-cloudrun";
import b2 from "@freeweave/adapter-b2";
import grafana from "@freeweave/adapter-grafana";
import neon from "@freeweave/adapter-neon";
import resend from "@freeweave/adapter-resend";
import tidb from "@freeweave/adapter-tidb";
import supabase from "@freeweave/adapter-supabase";
import render from "@freeweave/adapter-render";
import turso from "@freeweave/adapter-turso";
import upstash from "@freeweave/adapter-upstash";
import netlify from "@freeweave/adapter-netlify";
import vercel from "@freeweave/adapter-vercel";
import type { ProviderAdapter } from "@freeweave/core";

/** Built-in adapters. Community adapters (freeweave-adapter-*) are added at startup by loadAdapters(). */
export const builtInAdapters: readonly ProviderAdapter[] = [atlas, b2, brevo, cloudflare, cloudrun, grafana, neon, netlify, render, resend, supabase, tidb, turso, upstash, vercel];
