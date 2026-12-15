import { Download, FileText } from "lucide-react";
import { Card, CardHeader, PageHeader, Notice } from "../../../components/ui";

export const metadata = { title: "Reports" };

const REPORTS = [
  { href: "/content/export?range=lifetime", title: "Content performance", body: "Every publication with its latest metrics, quality flag and source. Filtered exports are available from the Content Library's CSV button." },
  { href: "/reports/follower-growth", title: "Instagram follower growth", body: "Daily follows, unfollows and net change as reported by Instagram, with suspect days flagged rather than removed." },
  { href: "/reports/trial-reels", title: "Trial Reel leaderboard", body: "All Trial Reels with age at observation, same-age index, shares, saves and retention indicators." },
  { href: "/reports/data-quality", title: "Data quality log", body: "All detected issues, open and resolved, with their resolution notes." },
  { href: "/reports/observations", title: "Raw observations (audit)", body: "The append-only observation log (newest 200,000 rows), including corrections and their superseded originals." },
];

export default function ReportsPage() {
  return (
    <div className="space-y-4">
      <PageHeader title="Reports" subtitle="Downloadable CSV exports built from stored data. Open in Excel, Numbers or Google Sheets." />
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {REPORTS.map((r) => (
          <Card key={r.href} className="flex flex-col">
            <CardHeader title={<span className="flex items-center gap-2"><FileText className="size-4 text-faint" />{r.title}</span>} />
            <p className="flex-1 text-xs leading-relaxed text-muted">{r.body}</p>
            <a href={r.href} className="mt-4 inline-flex w-fit items-center gap-1.5 rounded-lg border border-line bg-card-2 px-3 py-1.5 text-xs font-medium hover:border-line-2"><Download className="size-3.5" /> Download CSV</a>
          </Card>
        ))}
      </div>
      <Notice tone="neutral">Scheduled email reports and PDF summaries are in development and aren&apos;t available yet.</Notice>
    </div>
  );
}
