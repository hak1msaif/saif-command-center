import type pg from "pg";
import { METRICS } from "../platforms/registry.js";

const KIND_MAP: Record<string, string> = { short: "short", long_form: "long_form", reel: "reel", story: "story", carousel: "carousel", image: "image", video: "video" };

/** Upserts the verified metric registry into metric_definitions so the dashboard can show definitions and sources. */
export async function seedMetricDefinitions(client: pg.ClientBase): Promise<number> {
  let n = 0;
  for (const m of METRICS) {
    await client.query(
      `INSERT INTO metric_definitions
         (platform, metric_name, native_name, kind, unit, scope, applies_to, provider, required_scopes,
          is_estimated, in_development, latency_note, definition, source_doc_url, verified_on)
       VALUES ($1,$2,$3,$4,$5,$6,$7::media_kind[],$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT (platform, metric_name, provider) DO UPDATE SET
         native_name = EXCLUDED.native_name, kind = EXCLUDED.kind, unit = EXCLUDED.unit, scope = EXCLUDED.scope,
         applies_to = EXCLUDED.applies_to, required_scopes = EXCLUDED.required_scopes, is_estimated = EXCLUDED.is_estimated,
         in_development = EXCLUDED.in_development, latency_note = EXCLUDED.latency_note, definition = EXCLUDED.definition,
         source_doc_url = EXCLUDED.source_doc_url, verified_on = EXCLUDED.verified_on`,
      [
        m.platform, m.metricName, m.nativeName, m.kind, m.unit, m.scope, m.appliesTo.map((k) => KIND_MAP[k]),
        m.provider, m.requiredScopes, m.isEstimated ?? false, m.inDevelopment ?? false, m.latencyNote ?? null,
        m.evidence === "unverified" ? `[UNVERIFIED] ${m.definition}` : m.definition, m.sourceDocUrl, m.verifiedOn,
      ],
    );
    n++;
  }
  return n;
}
