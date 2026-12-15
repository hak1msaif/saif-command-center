import { redirect } from "next/navigation";
import { currentUser } from "../../lib/session";
import { LoginForm } from "./form";

export const dynamic = "force-dynamic";

export default async function LoginPage() {
  if (await currentUser()) redirect("/");
  return (
    <main className="grid min-h-screen place-items-center px-4">
      <div className="w-full max-w-sm rounded-xl border border-line bg-panel p-8">
        <p className="text-xs uppercase tracking-[0.2em] text-muted">SAIF Media</p>
        <h1 className="mb-6 mt-1 text-xl font-semibold">Command Center</h1>
        <LoginForm />
      </div>
    </main>
  );
}
