import type { Metadata } from "next";
import { CONTACT_EMAIL, PublicPage } from "../../components/PublicPage";

export const metadata: Metadata = { title: "Privacy policy", robots: { index: true, follow: true } };

const a = "text-accent underline";

export default function PrivacyPage() {
  return (
    <PublicPage title="Privacy policy" updated>
      <p>
        SAIF Media OS (&quot;the app&quot;, &quot;we&quot;) is a private tool that Hakim Saif uses to run his own content business.
        This policy explains what the app collects, why, where it is kept, and how to have it removed. The app has no public
        sign-up; it is used by Hakim and team members he invites.
      </p>

      <h2>1. Information the app collects</h2>
      <p><strong>From accounts the owner connects.</strong> When Hakim connects one of his own accounts and grants access, the app receives, through the platform&apos;s official API:</p>
      <ul>
        <li>Instagram (Meta Instagram API): basic profile, the list of posts and Reels, their insights (views, reach, likes, comments, shares, saves, follows), account totals and audience breakdowns.</li>
        <li>TikTok (TikTok for Developers): basic profile and counts (user.info.basic, user.info.profile, user.info.stats) and the list of videos with their public counts (video.list).</li>
        <li>YouTube (YouTube Data API and YouTube Analytics API): channel details, the list of videos and their statistics, and channel analytics reports.</li>
        <li>When publishing is turned on: permission to upload and post videos to that same account (Instagram content publishing, TikTok video.publish, YouTube upload). The app then sends only the videos, captions and settings the owner approved, and stores the platform&apos;s post ID and status.</li>
      </ul>
      <p><strong>Public data about other creators.</strong> For accounts the team chooses to follow as competitors, the app reads public business-profile numbers and public posts (Instagram Business Discovery, public YouTube channel data). It does not read private profiles, messages or anyone&apos;s personal account data.</p>
      <p><strong>Team accounts.</strong> Name, email, a salted password hash, sign-in sessions, and an audit log of actions taken in the app.</p>
      <p><strong>Production material.</strong> Ideas, scripts, briefs, recording notes, footage files and finished edits that the team creates or uploads.</p>

      <h2>2. How the information is used</h2>
      <ul>
        <li>To show the owner how his own videos and accounts perform.</li>
        <li>To plan, write, approve, edit and publish his own videos.</li>
        <li>To keep the app secure and working (sign-in, audit log, error logs, backups).</li>
      </ul>
      <p>The app does not sell data, does not show ads, and does not use data for advertising or to build profiles of people.</p>

      <h2>3. AI processing</h2>
      <p>
        The app uses AI models from OpenAI, Anthropic and xAI to draft research notes, plans, briefs and scripts for the owner.
        To do that it sends them the relevant scripts, briefs, brand notes the owner approved, and summary performance numbers
        (for example a video&apos;s views or a weekly total). These providers process the request through their business APIs to
        return an answer. The app never sends passwords or platform access tokens to an AI provider, and nothing an AI drafts is
        published without the owner&apos;s approval.
      </p>

      <h2>4. Google and YouTube data</h2>
      <p>
        SAIF Media OS&apos;s use and transfer of information received from Google APIs to any other app will adhere to the{" "}
        <a className={a} href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>, including the Limited Use requirements.
        YouTube data is used only to provide the features described above to the account owner. It is not used to train AI models.
      </p>
      <p>
        The app uses YouTube API Services. By connecting YouTube you also agree to the{" "}
        <a className={a} href="https://www.youtube.com/t/terms">YouTube Terms of Service</a>, and Google&apos;s use of data is covered by the{" "}
        <a className={a} href="https://policies.google.com/privacy">Google Privacy Policy</a>. You can remove the app&apos;s access at any time from your{" "}
        <a className={a} href="https://security.google.com/settings/security/permissions">Google account permissions page</a>.
      </p>

      <h2>5. Where data is kept and how it is protected</h2>
      <ul>
        <li>The app and its database run on DigitalOcean servers in New York, USA. Files are stored in a private DigitalOcean Spaces bucket in the same region.</li>
        <li>Platform access tokens are encrypted at rest (AES-256-GCM) and are only used by the server. They are never shown in the browser or given to AI models.</li>
        <li>All traffic uses HTTPS. Files are only reachable through short-lived, signed links issued to signed-in team members.</li>
        <li>Access inside the app is role-based, and significant actions are recorded in an audit log.</li>
        <li>The database is backed up daily. Backups are kept for 14 days on the server and 30 days in off-site storage.</li>
      </ul>

      <h2>6. Who the data is shared with</h2>
      <p>Only with the services the app needs to work: DigitalOcean (hosting and storage), the AI providers named above, and the social platforms themselves when the owner approves a post. Data may also be disclosed if the law requires it.</p>

      <h2 id="deletion">7. How long data is kept, and how to delete it</h2>
      <p>Platform data is kept while the account stays connected, so the owner can compare performance over time. Raw footage is deleted 90 days after its video is first published; finished edits are kept as the archive of the video.</p>
      <p>To remove the app&apos;s access to an account:</p>
      <ul>
        <li>TikTok: in the TikTok app, Settings and privacy, Security and permissions, Apps and services permissions, then remove SAIF Command Center.</li>
        <li>YouTube / Google: remove the app from your <a className={a} href="https://security.google.com/settings/security/permissions">Google account permissions</a>.</li>
        <li>Instagram: in Instagram settings, Website permissions, Apps and websites, then remove the app.</li>
      </ul>
      <p>
        To have data deleted, email <a className={a} href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>. We delete the data the app
        holds for that account within 30 days and confirm by email. Copies in backups are removed as those backups expire (at most 30 days later).
      </p>

      <h2>8. Children</h2>
      <p>The app is not meant for anyone under 18 and does not knowingly collect data from children.</p>

      <h2>9. Changes and contact</h2>
      <p>
        If this policy changes, the new version is posted here with a new effective date. Questions or requests:{" "}
        <a className={a} href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.
      </p>
    </PublicPage>
  );
}
