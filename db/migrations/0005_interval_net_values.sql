-- Provider-reported interval values can be net figures (e.g. YouTube Analytics daily likes or subscriber
-- changes after the provider removes spam/invalid activity), which can be negative. Keep the non-negative rule
-- for cumulative counters and gauges; allow negatives for interval and ratio kinds.
ALTER TABLE metric_observations DROP CONSTRAINT metric_observations_check2;
ALTER TABLE metric_observations ADD CONSTRAINT metric_observations_value_sign
  CHECK (value >= 0 OR kind IN ('ratio', 'interval'));
