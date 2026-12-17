import Link from "next/link";
import type { ReactNode } from "react";

// Public pages (no sign-in): what the app is, privacy policy and terms.
// Platform reviews (TikTok, Google, Meta) need these reachable without a login.
export const CONTACT_EMAIL = "hakim@closingsaif.com";
export const EFFECTIVE_DATE = "December 17, 2026";

export function PublicPage({ title, updated, children }: { title: string; updated?: boolean; children: ReactNode }) {
  return (
    <main className="mx-auto max-w-3xl px-4 py-10">
      <header className="mb-8 flex items-center gap-3">
        <div className="flex size-10 items-center justify-center rounded-xl bg-accent text-base font-bold text-white">S</div>
        <div>
          <p className="text-sm font-semibold">SAIF Media OS</p>
          <p className="text-xs text-muted">The Command Center of Hakim Saif&apos;s media company</p>
        </div>
      </header>
      <article className="rounded-2xl border border-line bg-card p-6 text-sm leading-6 sm:p-8 [&_h2]:mb-2 [&_h2]:mt-7 [&_h2]:text-base [&_h2]:font-semibold [&_li]:ml-5 [&_li]:list-disc [&_p]:mb-3 [&_ul]:mb-3">
        <h1 className="text-xl font-semibold">{title}</h1>
        {updated && <p className="mt-1 text-xs text-muted">Effective {EFFECTIVE_DATE}</p>}
        <div className="mt-5">{children}</div>
      </article>
      <footer className="mt-6 flex flex-wrap gap-x-5 gap-y-2 text-xs text-muted">
        <Link href="/about" className="hover:text-ink">About</Link>
        <Link href="/privacy" className="hover:text-ink">Privacy policy</Link>
        <Link href="/terms" className="hover:text-ink">Terms of service</Link>
        <Link href="/login" className="hover:text-ink">Team sign-in</Link>
        <a href={`mailto:${CONTACT_EMAIL}`} className="hover:text-ink">{CONTACT_EMAIL}</a>
      </footer>
    </main>
  );
}
