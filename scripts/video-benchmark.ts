/**
 * Video intelligence benchmark: N Instagram Reels (most and least viewed halves) described by Claude Haiku 5.5 and
 * Claude Opus 5.5 from six frames each, with a hard dollar cap. Approved by Hakim (Dec 18, under $1 planned).
 * Usage (worker): npx tsx scripts/video-benchmark.ts [sample=20] [capUsd=1.5]   Report JSON on stdout, progress on stderr.
 */
import pg from "pg";
import Anthropic from "@anthropic-ai/sdk";
import { runBenchmark } from "../src/video/benchmark.ts";

const sample = Math.min(30, Math.max(2, Number(process.argv[2] ?? 20) || 20));
const capUsd = Math.min(3, Math.max(0.1, Number(process.argv[3] ?? 1.5) || 1.5));
if (!process.env.ANTHROPIC_API_KEY) { console.error("ANTHROPIC_API_KEY is not set"); process.exit(1); }
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const library = (await pool.query("SELECT count(*)::int AS n FROM publications WHERE platform = 'instagram' AND media_kind = 'reel' AND deleted_on_platform_at IS NULL")).rows[0].n as number;
const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY.trim(), maxRetries: 1 });
const report = await runBenchmark(pool, client, { sample, capUsd, libraryReels: library, log: (s) => console.error(s) });
console.log(JSON.stringify(report));
await pool.end();
