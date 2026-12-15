import Link from "next/link";
import { signOut } from "../login/actions";
import { hasRole } from "../../../src/auth/auth";
import { requireUser } from "../../lib/session";

export const dynamic = "force-dynamic";

const NAV = [
  { href: "/", label: "Overview", min: "viewer" },
  { href: "/content", label: "Content", min: "viewer" },
  { href: "/integrations", label: "Integrations", min: "admin" },
] as const;

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser("viewer");
  return (
    <div className="flex min-h-screen">
      <aside className="hidden w-56 shrink-0 flex-col border-r border-line bg-charcoal p-4 md:flex">
        <div className="mb-8 px-2">
          <p className="text-[10px] uppercase tracking-[0.25em] text-muted">SAIF Media</p>
          <p className="font-semibold">Command Center</p>
        </div>
        <nav className="flex-1 space-y-1">
          {NAV.filter((n) => hasRole(user.role, n.min)).map((n) => (
            <Link key={n.href} href={n.href} className="block rounded-md px-2 py-1.5 text-sm text-muted hover:bg-panel hover:text-ink">{n.label}</Link>
          ))}
        </nav>
        <div className="border-t border-line pt-3 text-xs text-muted">
          <p className="truncate px-2">{user.displayName}</p>
          <p className="px-2 capitalize">{user.role}</p>
          <form action={signOut}><button className="mt-2 px-2 text-muted hover:text-ink">Sign out</button></form>
        </div>
      </aside>
      <main className="min-w-0 flex-1 p-6 md:p-8">{children}</main>
    </div>
  );
}
