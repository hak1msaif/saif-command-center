import { scriptDraft, type TaskHandler } from "./handlers.ts";
import { orgAssignment, orgMessage, orgSynthesis } from "./org.ts";

/** Every task kind the queue knows. A kind not listed here can't be created or run. */
export const HANDLERS: Record<string, TaskHandler<any, any>> = Object.fromEntries(
  [scriptDraft, orgMessage, orgAssignment, orgSynthesis].map((h) => [h.kind, h]),
);
