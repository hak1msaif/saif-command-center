import { cx } from "./ui";

const COLOR: Record<string, string> = { instagram: "text-ig", tiktok: "text-tt", youtube: "text-yt" };
const NAME: Record<string, string> = { instagram: "Instagram", tiktok: "TikTok", youtube: "YouTube" };

/** Simple platform glyphs (not official logos). */
export function PlatformIcon({ platform, className, colored = true }: { platform: string; className?: string; colored?: boolean }) {
  const cls = cx("shrink-0", colored && COLOR[platform], className ?? "size-4");
  if (platform === "instagram")
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={cls} role="img" aria-label={NAME[platform]}>
        <rect x="3" y="3" width="18" height="18" rx="5" /><circle cx="12" cy="12" r="4" /><circle cx="17.5" cy="6.5" r="1" fill="currentColor" stroke="none" />
      </svg>
    );
  if (platform === "tiktok")
    return (
      <svg viewBox="0 0 24 24" fill="currentColor" className={cls} role="img" aria-label={NAME[platform]}>
        <path d="M14.5 3h3c.2 1.9 1.6 3.4 3.5 3.6v3c-1.3 0-2.5-.4-3.5-1v6.2A5.8 5.8 0 1 1 11.7 9v3.1a2.8 2.8 0 1 0 2.8 2.8V3Z" />
      </svg>
    );
  if (platform === "youtube")
    return (
      <svg viewBox="0 0 24 24" fill="currentColor" className={cls} role="img" aria-label={NAME[platform]}>
        <path d="M21.6 7.2a2.5 2.5 0 0 0-1.8-1.8C18.2 5 12 5 12 5s-6.2 0-7.8.4A2.5 2.5 0 0 0 2.4 7.2C2 8.8 2 12 2 12s0 3.2.4 4.8a2.5 2.5 0 0 0 1.8 1.8c1.6.4 7.8.4 7.8.4s6.2 0 7.8-.4a2.5 2.5 0 0 0 1.8-1.8c.4-1.6.4-4.8.4-4.8s0-3.2-.4-4.8ZM10 15V9l5.2 3L10 15Z" />
      </svg>
    );
  return <span className={cls} />;
}
