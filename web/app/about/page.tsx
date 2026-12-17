import type { Metadata } from "next";
import Link from "next/link";
import { CONTACT_EMAIL, PublicPage } from "../../components/PublicPage";

export const metadata: Metadata = { title: "About", robots: { index: true, follow: true } };

export default function AboutPage() {
  return (
    <PublicPage title="About SAIF Media OS">
      <p>
        SAIF Media OS is a private, internal tool that Hakim Saif uses to run his own content business. It is not a
        public product and does not offer sign-ups. Only Hakim and the team members he invites can sign in.
      </p>
      <h2>What it does</h2>
      <ul>
        <li>Reads performance numbers for Hakim&apos;s own Instagram, TikTok and YouTube accounts through each platform&apos;s official API, so the team can see which videos work.</li>
        <li>Plans videos: ideas, scripts, recording sessions, footage and edits move through one approval-based workflow.</li>
        <li>Publishes finished videos to Hakim&apos;s own accounts, only after Hakim approves the exact video, caption and settings. Nothing is posted automatically because a file is ready.</li>
      </ul>
      <h2>Connected accounts</h2>
      <p>
        The tool only connects accounts that Hakim owns, after he signs in with that platform and grants access. Access can be
        removed at any time from the platform&apos;s own settings.
      </p>
      <p>
        Read the <Link href="/privacy" className="text-accent underline">privacy policy</Link> and the{" "}
        <Link href="/terms" className="text-accent underline">terms of service</Link>. Questions:{" "}
        <a href={`mailto:${CONTACT_EMAIL}`} className="text-accent underline">{CONTACT_EMAIL}</a>.
      </p>
    </PublicPage>
  );
}
