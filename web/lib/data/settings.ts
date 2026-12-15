import "server-only";
import { db } from "../db";

export interface Goal { target: number; by: string | null }
export type GoalKey = "combined" | "instagram" | "tiktok" | "youtube";
export type Goals = Partial<Record<GoalKey, Goal>>;

/** Defaults until the owner saves goals in Settings. */
export const DEFAULT_GOALS: Goals = { combined: { target: 100_000, by: null }, instagram: { target: 100_000, by: null } };

export async function getGoals(): Promise<{ goals: Goals; saved: boolean }> {
  const r = await db().query("SELECT value FROM app_settings WHERE key = 'follower_goals'");
  if (!r.rowCount) return { goals: DEFAULT_GOALS, saved: false };
  return { goals: r.rows[0].value as Goals, saved: true };
}
