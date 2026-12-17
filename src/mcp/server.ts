import type pg from "pg";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/server";
import { ORG_AGENTS } from "../agents/org.ts";
import type { McpPrincipal } from "./oauth.ts";
import * as T from "./tools.ts";
import { briefSchema } from "../agents/brief.ts";
import * as A from "./analytics.ts";

/**
 * One MCP server instance per request, bound to the caller's connection (grant). Read tools need saif:read; the two
 * propose_* tools are only listed when the connection was approved with saif:propose. Every call is audited.
 */
const CALLS_PER_MINUTE = 60;
const recent = new Map<string, number[]>();

export function rateLimited(grantId: string, now = Date.now()): boolean {
  const list = (recent.get(grantId) ?? []).filter((t) => now - t < 60_000);
  const over = list.length >= CALLS_PER_MINUTE;
  if (!over) list.push(now);
  recent.set(grantId, list);
  return over;
}

const SERVER_INSTRUCTIONS = `This is Hakim Saif's SAIF Media Command Center. You can read production content (scripts, briefs, status),
brand knowledge Hakim approved for this chat's role (ChatGPT = Chief Creative Director, Claude = Editorial Director), AI War Room conversations, and analytics for his own Instagram, TikTok and YouTube accounts
(platform totals, individual video performance, audience, follower growth, Trial Reel results, breakouts, production targets and tracked competitors). You cannot publish, approve, or change
anything directly: propose_* tools create drafts that wait for Hakim's approval in the War Room. Don't invent facts about Hakim; use brand
knowledge. Analytics rules: quote numbers with the date they were observed; a null means the platform doesn't provide that number (never
treat it as 0); compare videos at a similar age; combined follower counts are not unique people.`;

export function buildMcpServer(db: pg.Pool | pg.Client, who: McpPrincipal): McpServer {
  const server = new McpServer({ name: "saif-command-center", version: "1.0.0" }, { instructions: SERVER_INSTRUCTIONS });

  const run = (tool: string, scope: "saif:read" | "saif:propose", fn: (args: any) => Promise<unknown>) => async (args: any) => {
    const started = Date.now();
    let ok = true, error: string | null = null, resultCount: number | null = null;
    try {
      if (!who.scopes.includes(scope)) throw Object.assign(new Error(`This connection wasn't approved for ${scope}`), { code: "P0001" });
      if (rateLimited(who.grantId)) throw Object.assign(new Error("Too many calls; wait a minute"), { code: "P0001" });
      const out = await fn(args ?? {});
      resultCount = countOf(out);
      return { content: [{ type: "text" as const, text: JSON.stringify(out, null, 1) }] };
    } catch (e) {
      ok = false;
      const known = (e as { code?: string }).code === "P0001";
      error = known ? (e as Error).message : "Internal error";
      if (!known) console.error("[mcp]", tool, e);
      return { content: [{ type: "text" as const, text: error }], isError: true };
    } finally {
      const idArgs = Object.fromEntries(Object.entries(args ?? {}).filter(([k]) => ["code", "id", "state", "to", "thread_id", "limit", "platform", "days", "since", "until", "trial", "classification", "sort", "offset", "hours", "status", "confidence"].includes(k)));
      await db.query("INSERT INTO audit_log (actor_user_id, actor_service, action, subject_type, subject_id, detail) VALUES ($1, $2, 'mcp_tool_called', 'mcp_grant', $3, $4)",
        [who.userId, `mcp:${who.app}`, who.grantId, JSON.stringify({ tool, ok, error, args: idArgs, count: resultCount, ms: Date.now() - started })]).catch((e) => console.error("[mcp] audit", e));
    }
  };
  const countOf = (out: unknown): number | null => {
    if (!out || typeof out !== "object") return null;
    const o = out as Record<string, unknown>;
    if (typeof o.count === "number") return o.count;
    for (const k of ["entries", "videos", "items", "conversations", "trials", "posts", "competitors", "reels", "listed"]) if (Array.isArray(o[k])) return (o[k] as unknown[]).length;
    return Array.isArray(out) ? out.length : null;
  };
  const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

  server.registerTool("list_content", {
    title: "List production content",
    description: "Content items in the production pipeline, newest first: code (SAIF-000123), title, lifecycle state, priority, pillar, deadline, current script version.",
    inputSchema: z.object({
      state: z.string().max(60).optional().describe("Only items in this lifecycle state, e.g. script_ready_for_review"),
      search: z.string().max(100).optional().describe("Text in the title, or a code"),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    annotations: read,
  }, run("list_content", "saif:read", (a) => T.listContent(db, a)));

  server.registerTool("get_content", {
    title: "Get one content item",
    description: "One content item by code: its creative brief, status, and current script (with whether Hakim approved that exact version).",
    inputSchema: z.object({ code: z.string().min(4).max(20).describe("Content code, e.g. SAIF-000123") }),
    annotations: read,
  }, run("get_content", "saif:read", (a) => T.getContent(db, a.code)));

  server.registerTool("get_brand_knowledge", {
    title: "Brand knowledge approved for this chat",
    description: "Brand facts, voice, positioning and restrictions Hakim approved for this chat's role (ChatGPT = Chief Creative Director, Claude = Editorial Director). Anything not here is not approved: don't invent personal facts.",
    inputSchema: z.object({}),
    annotations: read,
  }, run("get_brand_knowledge", "saif:read", () => T.brandKnowledge(db, who.app)));

  server.registerTool("list_war_room_conversations", {
    title: "List War Room conversations",
    description: "Recent conversations between Hakim and the AI organization (Chief Creative Director, Editorial Director, Chief Intelligence Officer).",
    inputSchema: z.object({ limit: z.number().int().min(1).max(50).optional() }),
    annotations: read,
  }, run("list_war_room_conversations", "saif:read", (a) => T.listThreads(db, a.limit)));

  server.registerTool("get_war_room_conversation", {
    title: "Read a War Room conversation",
    description: "All messages, assignments, reports and deliverables in one War Room conversation.",
    inputSchema: z.object({ id: z.string().uuid().describe("Conversation id from list_war_room_conversations") }),
    annotations: read,
  }, run("get_war_room_conversation", "saif:read", (a) => T.getThread(db, a.id)));

  const platform = z.enum(["instagram", "tiktok", "youtube"]).optional().describe("Only this platform; leave out for all connected platforms");
  server.registerTool("get_platform_overview", {
    title: "Platform overview",
    description: "Per connected account: current followers and change over the window, posts published in the window (Trial Reels vs regular, their lifetime views, likes, shares, saves, engagement rate), Instagram account-level totals with the exact window they cover, YouTube daily analytics sums, and when each data sync last ran.",
    inputSchema: z.object({ platform, days: z.union([z.literal(7), z.literal(30), z.literal(90)]).optional().describe("Window in days (default 30)") }),
    annotations: read,
  }, run("get_platform_overview", "saif:read", (a) => A.platformOverview(db, a)));

  server.registerTool("list_videos", {
    title: "List videos with performance",
    description: "Hakim's published posts and videos with their latest metrics (views, reach, likes, comments, shares, saves, engagement rate, shares and saves per 1,000 views, average watch time, skip rate) and the post's age when observed. Filter by platform, dates, Trial Reels or text; sort by date or performance.",
    inputSchema: z.object({
      platform,
      since: z.string().max(30).optional().describe("Published on or after this date, e.g. 2026-11-01"),
      until: z.string().max(30).optional().describe("Published before this date"),
      trial: z.boolean().optional().describe("true = only Instagram Trial Reels (incl. graduated), false = only original posts (unclassified Instagram Reels excluded)"),
      classification: z.enum(["original", "trial", "graduated_trial", "unclassified"]).optional().describe("Instagram Reels with this classification"),
      search: z.string().max(100).optional().describe("Text in the caption or title, or a platform media id"),
      sort: z.enum(["published", "views", "engagement_rate", "shares_per_1k", "saves_per_1k"]).optional(),
      limit: z.number().int().min(1).max(50).optional(),
      offset: z.number().int().min(0).max(100000).optional(),
    }),
    annotations: read,
  }, run("list_videos", "saif:read", (a) => A.listVideos(db, a)));

  server.registerTool("get_video_performance", {
    title: "One video's performance",
    description: "Everything measured for one post or video: a consistent metrics snapshot with ratios, the latest value of every metric with its source, how it compares with similar posts at the same age (percentile, medians), its views over time, YouTube daily analytics, and any Trial Reel experiment it belongs to.",
    inputSchema: z.object({ id: z.string().min(3).max(80).describe("Video id from list_videos, or the platform's media id") }),
    annotations: read,
  }, run("get_video_performance", "saif:read", (a) => A.videoPerformance(db, a.id)));

  server.registerTool("get_audience", {
    title: "Audience intelligence",
    description: "Latest audience breakdowns: follower and engaged-audience age, gender, country and city; the hours followers are online; and the follower vs non-follower split of views and reach. Each comes with the window it covers.",
    inputSchema: z.object({ platform }),
    annotations: read,
  }, run("get_audience", "saif:read", (a) => A.audience(db, a)));

  server.registerTool("get_follower_growth", {
    title: "Follower growth and goals",
    description: "Follower counts per day for each platform, Instagram daily follows, unfollows and net growth, and progress toward Hakim's follower goals (remaining and needed per day).",
    inputSchema: z.object({ platform, days: z.number().int().min(7).max(365).optional().describe("Days of history (default 90)") }),
    annotations: read,
  }, run("get_follower_growth", "saif:read", (a) => A.followerGrowth(db, a)));

  server.registerTool("get_trial_reel_results", {
    title: "Trial Reel results",
    description: "Instagram Trial Reels: how many, each trial's views, shares, saves, watch time and skip rate, an index against typical trials at the same age, the best and worst performers, and any A/B experiments with an evidence-based verdict.",
    inputSchema: z.object({
      since: z.string().max(30).optional().describe("Only trials published on or after this date"),
      sort: z.enum(["recent", "best", "worst"]).optional().describe("recent (default), or best/worst by index (trials at least 48 h old)"),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    annotations: read,
  }, run("get_trial_reel_results", "saif:read", (a) => A.trialReelResults(db, a)));

  server.registerTool("get_reel_classification", {
    title: "Instagram Reel classification",
    description: "How Hakim's Instagram Reels are classified (original, Trial Reel, graduated Trial Reel, unclassified), where each label came from, how many are locked, recent corrections, and a list of Reels in one class. Instagram's API has no Trial Reel field, so unclassified means unknown and is excluded from trial/original benchmarks.",
    inputSchema: z.object({
      classification: z.enum(["original", "trial", "graduated_trial", "unclassified"]).optional().describe("List Reels with this classification (default: none listed)"),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    annotations: read,
  }, run("get_reel_classification", "saif:read", (a) => A.reelClassification(db, a)));

  server.registerTool("get_creative_matches", {
    title: "Cross-platform creative matching",
    description: "Uploads vs unique creatives per platform, and candidate pairs of posts that look like the same video across Instagram, TikTok and YouTube (or a variant on one platform), with each signal's value. Only pairs Hakim confirmed are linked.",
    inputSchema: z.object({
      status: z.enum(["pending", "confirmed", "rejected"]).optional().describe("Which candidates to list (default pending)"),
      confidence: z.enum(["high", "medium", "low"]).optional(),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    annotations: read,
  }, run("get_creative_matches", "saif:read", (a) => A.creativeMatches(db, a)));

  server.registerTool("get_breakouts", {
    title: "Breakout radar",
    description: "Every post from the last hours (default 72) with its views against similar posts at the same age: breakout, above typical, typical, below typical, or not enough history. Uses real observations only.",
    inputSchema: z.object({ hours: z.number().int().min(1).max(168).optional().describe("How far back to look, in hours (default 72)") }),
    annotations: read,
  }, run("get_breakouts", "saif:read", (a) => A.breakouts(db, a)));

  server.registerTool("get_production_targets", {
    title: "Production targets and output",
    description: "Hakim's production targets (originals per day, Trial Reel variants per original, long-form YouTube per week) and what was actually published each day of the last week, per platform.",
    inputSchema: z.object({}),
    annotations: read,
  }, run("get_production_targets", "saif:read", () => A.productionTargets(db)));

  server.registerTool("get_competitors", {
    title: "Competitors",
    description: "The competitor accounts Hakim tracks (Instagram and YouTube): followers and their 7- and 30-day change, posts in the last 30 days with median views and likes, and their best recent posts with counts and when they were read.",
    inputSchema: z.object({
      days: z.number().int().min(1).max(90).optional().describe("Window for best posts, in days (default 30)"),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    annotations: read,
  }, run("get_competitors", "saif:read", (a) => A.competitorsOverview(db, a)));

  if (who.scopes.includes("saif:propose")) {
    const draft = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
    server.registerTool("propose_war_room_message", {
      title: "Draft a War Room message",
      description: "Drafts a message to one agent or the whole AI organization. It is NOT sent: Hakim reviews it in the War Room and sends or rejects it.",
      inputSchema: z.object({
        to: z.enum([...ORG_AGENTS, "all"]),
        body: z.string().min(1).max(8000),
        thread_id: z.string().uuid().optional().describe("Reply in this conversation instead of starting a new one"),
      }),
      annotations: draft,
    }, run("propose_war_room_message", "saif:propose", (a) => T.proposeWarRoomMessage(db, who, { to: a.to, body: a.body, threadId: a.thread_id })));

    server.registerTool("propose_script_draft", {
      title: "Draft a script for a content item",
      description: "Submits a script draft for a content item. It is NOT saved as a script until Hakim accepts it, and an accepted draft still needs his normal script approval.",
      inputSchema: z.object({
        code: z.string().min(4).max(20),
        title: z.string().min(1).max(140),
        body: z.string().min(20).max(20000).describe("The full script as Hakim would say it"),
        hooks: z.array(z.string().max(400)).max(5).optional(),
        notes: z.string().max(2000).optional().describe("Anything Hakim should know when reviewing"),
      }),
      annotations: draft,
    }, run("propose_script_draft", "saif:propose", (a) => T.proposeScriptDraft(db, who, a)));
    server.registerTool("propose_creative_assignment", {
      title: "Propose a structured creative assignment",
      description: "Files one complete creative brief (every field the SAIF directive lists). It is NOT produced: Hakim reviews it in the Decision Center. If he accepts, the Command Center creates the content item, mints its ID and asks the Editorial Director for a script draft, which still needs his script approval. Quote analytics only from the analytics tools, with dates; never invent numbers.",
      inputSchema: briefSchema,
      annotations: draft,
    }, run("propose_creative_assignment", "saif:propose", (a) => T.proposeCreativeAssignment(db, who, a)));
  }
  return server;
}
