import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "SAIF Media OS", template: "%s · SAIF Media OS" }, robots: { index: false, follow: false },
  appleWebApp: { capable: true, title: "SAIF", statusBarStyle: "black-translucent" }, icons: { apple: "/icons/icon-180.png" },
};
export const viewport: Viewport = { themeColor: "#09090b", width: "device-width", initialScale: 1 };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen antialiased">{children}</body>
    </html>
  );
}
