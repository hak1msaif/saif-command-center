import type { Metadata } from "next";
import Link from "next/link";
import { CONTACT_EMAIL, PublicPage } from "../../components/PublicPage";

export const metadata: Metadata = { title: "Terms of service", robots: { index: true, follow: true } };

const a = "text-accent underline";

export default function TermsPage() {
  return (
    <PublicPage title="Terms of service" updated>
      <p>
        These terms cover the use of SAIF Media OS (&quot;the app&quot;), a private tool operated by Hakim Saif to run his own content
        business. By signing in or connecting an account you agree to them.
      </p>

      <h2>1. Who can use the app</h2>
      <p>The app is invitation-only. Accounts are created by the owner for his team. You must be at least 18, keep your sign-in private, and use only the access your role gives you.</p>

      <h2>2. Connected platforms</h2>
      <p>
        The app connects only to accounts the owner holds, through each platform&apos;s official API. Use of those features is also
        subject to the platforms&apos; own rules:{" "}
        <a className={a} href="https://www.tiktok.com/legal/page/global/terms-of-service/en">TikTok Terms of Service</a>,{" "}
        <a className={a} href="https://www.youtube.com/t/terms">YouTube Terms of Service</a> and{" "}
        <a className={a} href="https://help.instagram.com/581066165581870">Instagram Terms of Use</a>. By using the YouTube features you agree to be bound by the YouTube Terms of Service.
      </p>

      <h2>3. Publishing</h2>
      <p>
        The app posts only videos the owner has approved, with the exact file, caption and settings that were approved. If any of
        those change after approval, the approval no longer applies and the video must be approved again. The owner can pause
        all publishing at any time. Each post follows the platform&apos;s own limits and settings, such as privacy level and content disclosure.
      </p>

      <h2>4. Your content</h2>
      <p>
        Scripts, footage, edits and other material made for the business belong to the business, or to whoever owns them under
        their agreement with it. The app does not claim ownership of any content. Content must not break the law or the
        platforms&apos; rules, and must not use music or material the business does not have the right to use.
      </p>

      <h2>5. AI drafts</h2>
      <p>The app uses AI models to draft research, plans and scripts. Drafts can be wrong; a person reviews them, and nothing an AI writes is published without the owner&apos;s approval.</p>

      <h2>6. Acceptable use</h2>
      <p>Do not try to reach data or functions your role does not allow, interfere with the app, share access tokens or links outside the team, or use the app to collect data about people.</p>

      <h2>7. Availability and liability</h2>
      <p>The app is provided as is, for internal use. It may change or be unavailable at times. To the extent the law allows, the operator is not liable for indirect losses from its use, including platform outages or posts the platforms reject.</p>

      <h2>8. Ending access</h2>
      <p>The owner can remove a team member&apos;s access at any time. Connected platforms can be disconnected as described in the <Link className={a} href="/privacy#deletion">privacy policy</Link>.</p>

      <h2>9. Changes and contact</h2>
      <p>
        Updated terms are posted here with a new effective date. Questions:{" "}
        <a className={a} href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.
      </p>
    </PublicPage>
  );
}
