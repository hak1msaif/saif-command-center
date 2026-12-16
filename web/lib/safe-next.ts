/** Only the AI-chat consent page may be a post-login destination (no open redirects). */
export function safeNext(v: unknown): string | null {
  const s = typeof v === "string" ? v : "";
  return s.startsWith("/oauth/authorize?") && !s.includes("\\") && s.length < 4000 ? s : null;
}
