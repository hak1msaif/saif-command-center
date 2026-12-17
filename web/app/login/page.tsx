import Link from "next/link";
import { redirect } from "next/navigation";
import { currentUser } from "../../lib/session";
import { LoginForm } from "./form";
import { safeNext } from "../../lib/safe-next";

export const dynamic = "force-dynamic";

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  const next = safeNext((await searchParams).next);
  if (await currentUser()) redirect(next ?? "/founder");
  return (
    <main className="flex min-h-screen flex-col items-center justify-center px-4">
      <div className="w-full max-w-sm rounded-2xl border border-line bg-card p-8 shadow-2xl">
        <div className="mb-6 flex items-center gap-3">
          <div className="flex size-10 items-center justify-center rounded-xl bg-accent text-base font-bold text-white">S</div>
          <div><h1 className="text-base font-semibold">SAIF Media OS</h1><p className="text-xs text-muted">Command Center sign-in</p></div>
        </div>
        <LoginForm next={next} />
      </div>
      <nav className="mt-5 flex gap-4 text-xs text-muted">
        <Link href="/about" className="hover:text-ink">About</Link>
        <Link href="/privacy" className="hover:text-ink">Privacy</Link>
        <Link href="/terms" className="hover:text-ink">Terms</Link>
      </nav>
    </main>
  );
}
