import { scriptDraft, type TaskHandler } from "./handlers.ts";
import { orgAssignment, orgMessage, orgSynthesis } from "./org.ts";
import { creativeBrief } from "./brief.ts";
import { competitorReport } from "../competitors/report.ts";
import { dailyBrief, dailyPlan, dailyResearch } from "../cycle/daily.ts";

/** Every task kind the queue knows. A kind not listed here can't be created or run. */
export const HANDLERS: Record<string, TaskHandler<any, any>> = Object.fromEntries(
  [scriptDraft, creativeBrief, competitorReport, orgMessage, orgAssignment, orgSynthesis, dailyResearch, dailyPlan, dailyBrief].map((h) => [h.kind, h]),
);
