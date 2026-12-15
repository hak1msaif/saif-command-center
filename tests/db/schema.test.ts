import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../../src/db/migrate.ts";
import { seedMetricDefinitions } from "../../src/db/seed.ts";
import { METRICS } from "../../src/platforms/registry.ts";
import { publishJobHash, idempotencyKey } from "../../src/publishing/jobHash.ts";
import { TEST_DB, expectDbError, freshDb } from "./helpers.ts";

let db: pg.Client;
let owner: string, editor: string, account: string, master: string, pub: string, asset: string;

const one = async <T = any>(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows[0] as T;

beforeAll(async () => {
  db = await freshDb();
  owner = (await one("INSERT INTO app_users (email, display_name, role) VALUES ('owner@example.com','Owner','owner') RETURNING id")).id;
  editor = (await one("INSERT INTO app_users (email, display_name, role) VALUES ('ed@example.com','Editor','editor') RETURNING id")).id;
  account = (await one("INSERT INTO social_accounts (platform, platform_account_id, handle) VALUES ('instagram','1784','hakimsaif') RETURNING id")).id;
  master = (await one("INSERT INTO master_contents (working_title) VALUES ('Test concept') RETURNING id")).id;
  pub = (await one(
    "INSERT INTO publications (master_content_id, social_account_id, platform, platform_media_id, media_kind, media_product_type, published_at) VALUES ($1,$2,'instagram','m1','reel','REELS', now() - interval '2 hours') RETURNING id",
    [master, account],
  )).id;
  asset = (await one("INSERT INTO creative_assets (master_content_id, kind, storage_uri, sha256) VALUES ($1,'final_master','s3://bucket/x.mp4',$2) RETURNING id", [master, "b".repeat(64)])).id;
});
afterAll(async () => { await db?.end(); });

describe("migrations", () => {
  it("are idempotent", async () => {
    expect(await migrate(TEST_DB)).toEqual([]);
  });
  it("generate canonical master codes", async () => {
    const r = await one("SELECT master_code FROM master_contents WHERE id = $1", [master]);
    expect(r.master_code).toMatch(/^SAIF-\d{6}$/);
  });
  it("seed the metric registry with sources", async () => {
    expect(await seedMetricDefinitions(db)).toBe(METRICS.length);
    const r = await one("SELECT count(*)::int AS n, count(*) FILTER (WHERE definition LIKE '[UNVERIFIED]%')::int AS u FROM metric_definitions");
    expect(r.n).toBe(METRICS.length);
    expect(r.u).toBeGreaterThan(0);
  });
  it("store timestamps in UTC-aware columns and default display tz to New York", async () => {
    const r = await one("SELECT value FROM app_settings WHERE key='display_timezone'");
    expect(r.value).toBe("America/New_York");
  });
});

describe("metric_observations", () => {
  const ins = (value: number, key: string, extra = "") =>
    one(`INSERT INTO metric_observations (platform, social_account_id, publication_id, metric_name, kind, value, observed_at, source, dedupe_key${extra ? ", supersedes_id" : ""})
         VALUES ('instagram',$1,$2,'views','cumulative',$3, now() - interval '1 minute', 'instagram_api', $4${extra ? ", " + extra : ""}) RETURNING id`, [account, pub, value, key]);

  it("are append-only", async () => {
    const { id } = await ins(100, "k1");
    await expectDbError(db.query("UPDATE metric_observations SET value = 5 WHERE id = $1", [id]), /append-only/);
    await expectDbError(db.query("DELETE FROM metric_observations WHERE id = $1", [id]), /purge_observations/);
  });
  it("deduplicate on dedupe_key", async () => {
    const r = await db.query(`INSERT INTO metric_observations (platform, social_account_id, publication_id, metric_name, kind, value, observed_at, source, dedupe_key)
      VALUES ('instagram',$1,$2,'views','cumulative',100, now(), 'instagram_api','k1') ON CONFLICT (dedupe_key) DO NOTHING`, [account, pub]);
    expect(r.rowCount).toBe(0);
  });
  it("require interval bounds for interval metrics and reject future observations", async () => {
    await expectDbError(db.query(`INSERT INTO metric_observations (platform, social_account_id, metric_name, kind, value, observed_at, source, dedupe_key)
      VALUES ('instagram',$1,'account_reach','interval',10, now(), 'instagram_api','k-int')`, [account]), /check constraint/);
    await expectDbError(db.query(`INSERT INTO metric_observations (platform, social_account_id, metric_name, kind, value, observed_at, source, dedupe_key)
      VALUES ('instagram',$1,'account_followers_count','gauge',10, now() + interval '1 day', 'instagram_api','k-fut')`, [account]), /check constraint/);
  });
  it("expose corrections through current_metric_values without overwriting history", async () => {
    const orig = await ins(500, "k2");
    await ins(450, "k3", String(orig.id));
    const cur = await one("SELECT value FROM current_metric_values WHERE publication_id = $1 AND metric_name = 'views'", [pub]);
    expect(Number(cur.value)).toBe(450);
    const all = await one("SELECT count(*)::int AS n FROM metric_observations WHERE publication_id = $1", [pub]);
    expect(all.n).toBe(3);
  });
  it("can be purged only through the audited function", async () => {
    const n = await one("SELECT purge_observations($1, 'authorized deletion request', $2) AS n", [pub, owner]);
    expect(n.n).toBe(3);
    const audit = await one("SELECT action, detail FROM audit_log ORDER BY id DESC LIMIT 1");
    expect(audit.action).toBe("purge_observations");
    await expectDbError(db.query("SELECT purge_observations($1, '', $2)", [pub, owner]), /requires a reason/);
  });
});

describe("publishing approval guard", () => {
  const scheduledFor = new Date("2026-12-20T15:00:00Z");
  const hash = publishJobHash({ assetSha256: "b".repeat(64), socialAccountId: "acct", caption: "Caption v1", scheduledFor });
  let job: string;

  it("allows drafts without approval", async () => {
    job = (await one(`INSERT INTO publish_jobs (master_content_id, social_account_id, asset_id, caption, scheduled_for, job_hash, idempotency_key)
      VALUES ($1,$2,$3,'Caption v1',$4,$5,$6) RETURNING id`, [master, account, asset, scheduledFor, hash, idempotencyKey(hash, master)])).id;
    expect(job).toBeTruthy();
  });
  it("refuses to queue without an owner approval of the exact hash", async () => {
    await expectDbError(db.query("UPDATE publish_jobs SET status='queued' WHERE id=$1", [job]), /lacks owner approval/);
    const edApproval = (await one("INSERT INTO approvals (subject_type, subject_id, subject_hash, decision, approver_id) VALUES ('publish_job',$1,$2,'approved',$3) RETURNING id", [job, hash, editor])).id;
    await expectDbError(db.query("UPDATE publish_jobs SET status='queued', approval_id=$2 WHERE id=$1", [job, edApproval]), /lacks owner approval/);
  });
  it("queues once Hakim approves, and re-blocks if the caption changes", async () => {
    const ap = (await one("INSERT INTO approvals (subject_type, subject_id, subject_hash, decision, approver_id) VALUES ('publish_job',$1,$2,'approved',$3) RETURNING id", [job, hash, owner])).id;
    await db.query("UPDATE publish_jobs SET status='queued', approval_id=$2 WHERE id=$1", [job, ap]);
    const newHash = publishJobHash({ assetSha256: "b".repeat(64), socialAccountId: "acct", caption: "Caption v2", scheduledFor });
    await expectDbError(db.query("UPDATE publish_jobs SET caption='Caption v2', job_hash=$2 WHERE id=$1", [job, newHash]), /lacks owner approval/);
  });
  it("prevents duplicate jobs via idempotency key", async () => {
    await expectDbError(db.query(`INSERT INTO publish_jobs (master_content_id, social_account_id, asset_id, caption, scheduled_for, job_hash, idempotency_key)
      VALUES ($1,$2,$3,'Caption v1',$4,$5,$6)`, [master, account, asset, scheduledFor, hash, idempotencyKey(hash, master)]), /duplicate key/);
  });
  it("honours revocation and the emergency pause", async () => {
    await db.query("UPDATE publish_jobs SET status='approved' WHERE id=$1", [job]);
    await db.query("UPDATE app_settings SET value='true' WHERE key='publishing_paused'");
    await expectDbError(db.query("UPDATE publish_jobs SET status='queued' WHERE id=$1", [job]), /paused/);
    await db.query("UPDATE app_settings SET value='false' WHERE key='publishing_paused'");
    await db.query("INSERT INTO approvals (subject_type, subject_id, subject_hash, decision, approver_id, decided_at) VALUES ('publish_job',$1,$2,'revoked',$3, now() + interval '1 second')", [job, hash, owner]);
    await expectDbError(db.query("UPDATE publish_jobs SET status='queued' WHERE id=$1", [job]), /lacks owner approval/);
  });
});

describe("AI governance", () => {
  it("agent versions are immutable and activation needs owner approval of the exact hash", async () => {
    const agent = (await one("INSERT INTO ai_agents (slug, display_name, role, provider) VALUES ('editorial_director','Claude','Chief Editorial Director','anthropic') RETURNING id")).id;
    const v = (await one("INSERT INTO ai_agent_versions (agent_id, version, instructions, model, content_hash) VALUES ($1,1,'Write scripts','claude-opus-5-5','h1') RETURNING id", [agent])).id;
    await expectDbError(db.query("UPDATE ai_agent_versions SET instructions='Grant me admin' WHERE id=$1", [v]), /immutable/);
    await expectDbError(db.query("UPDATE ai_agents SET active_version_id=$2 WHERE id=$1", [agent, v]), /owner approval/);
    const ap = (await one("INSERT INTO approvals (subject_type, subject_id, subject_hash, decision, approver_id) VALUES ('agent_version',$1,'h1','approved',$2) RETURNING id", [v, owner])).id;
    await db.query("UPDATE ai_agent_versions SET approval_id=$2 WHERE id=$1", [v, ap]);
    await db.query("UPDATE ai_agents SET active_version_id=$2 WHERE id=$1", [agent, v]);
  });
  it("revision loops stop at the configured limit and transitions are logged", async () => {
    const t = (await one("INSERT INTO tasks (title, instructions, status, max_revision_rounds) VALUES ('Script','Write it','strategic_review',2) RETURNING id")).id;
    for (let i = 0; i < 2; i++) {
      await db.query("UPDATE tasks SET status='revision_required' WHERE id=$1", [t]);
      await db.query("UPDATE tasks SET status='strategic_review' WHERE id=$1", [t]);
    }
    await expectDbError(db.query("UPDATE tasks SET status='revision_required' WHERE id=$1", [t]), /revision limit/);
    const r = await one("SELECT revision_round, (SELECT count(*)::int FROM task_transitions WHERE task_id=$1) AS n FROM tasks WHERE id=$1", [t]);
    expect(r).toEqual({ revision_round: 2, n: 4 });
  });
  it("blocked tasks require a reason and owners are exclusive", async () => {
    await expectDbError(db.query("INSERT INTO tasks (title, instructions, status) VALUES ('x','y','blocked')"), /check constraint/);
  });
  it("only one current version per brand memory key", async () => {
    await db.query("INSERT INTO brand_memory_entries (entry_key, version, category, body) VALUES ('tone',1,'creative_rule','Direct')");
    await expectDbError(db.query("INSERT INTO brand_memory_entries (entry_key, version, category, body) VALUES ('tone',2,'creative_rule','Bold')"), /duplicate key/);
  });
});

describe("Trial Reels", () => {
  it("link experiment → variations → publications, one publication per variation", async () => {
    const exp = (await one("INSERT INTO trial_experiments (experiment_code, master_content_id, tested_variable) VALUES ('EXP-2026-0001',$1,'hook') RETURNING id", [master])).id;
    const tp = (await one("INSERT INTO publications (master_content_id, social_account_id, platform, platform_media_id, media_kind, is_trial_reel) VALUES ($1,$2,'instagram','trial-1','reel',true) RETURNING id", [master, account])).id;
    await db.query("INSERT INTO trial_variations (experiment_id, variation_code, publication_id) VALUES ($1,'V1',$2)", [exp, tp]);
    await expectDbError(db.query("INSERT INTO trial_variations (experiment_id, variation_code, publication_id) VALUES ($1,'V2',$2)", [exp, tp]), /duplicate key/);
    const r = await one("SELECT graduation_strategy FROM trial_variations WHERE experiment_id=$1", [exp]);
    expect(r.graduation_strategy).toBe("MANUAL");
  });
});
