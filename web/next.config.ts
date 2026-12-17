import path from "node:path";
import type { NextConfig } from "next";

const root = path.resolve(import.meta.dirname, "..");

// Footage goes from the browser straight to the private bucket (presigned part uploads), so the page may connect to it.
// Headers are fixed at build time; SPACES_ENDPOINT at build adds a local S3 stand-in for testing.
const bucketOrigin = `https://${process.env.SPACES_BUCKET || "saif-media"}.${process.env.SPACES_REGION || "nyc3"}.digitaloceanspaces.com`;
const connectSrc = ["'self'", bucketOrigin, ...(process.env.SPACES_ENDPOINT ? [new URL(process.env.SPACES_ENDPOINT).origin] : [])].join(" ");

const securityHeaders = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "same-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  {
    key: "Content-Security-Policy",
    value: [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      // platform thumbnails (Instagram/TikTok/YouTube CDNs)
      "img-src 'self' data: https://*.cdninstagram.com https://*.fbcdn.net https://*.tiktokcdn.com https://*.tiktokcdn-us.com https://i.ytimg.com",
      `connect-src ${connectSrc}`,
      // click-to-load previews of the owner's own posts on the platforms' official embed players
      "frame-src https://www.instagram.com https://www.tiktok.com https://www.youtube-nocookie.com",
      "font-src 'self' data:",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join("; "),
  },
];

const config: NextConfig = {
  output: "standalone",
  outputFileTracingRoot: root,
  turbopack: { root },
  serverExternalPackages: ["pg"],
  poweredByHeader: false,
  // Brand documents are imported as text through a Server Action (owner only); the default 1 MB is too small for the master archive.
  experimental: { serverActions: { bodySizeLimit: "2mb" } },
  async headers() {
    return [
      { source: "/((?!oauth/).*)", headers: securityHeaders },
      // The phone-alert service worker is always fetched fresh.
      { source: "/sw.js", headers: [{ key: "Cache-Control", value: "no-cache, no-store, must-revalidate" }, { key: "Content-Type", value: "application/javascript; charset=utf-8" }] },
      // The consent page sends the browser back to the AI app that asked (Claude or ChatGPT) after the owner decides.
      { source: "/oauth/:path*", headers: securityHeaders.map((h) => h.key !== "Content-Security-Policy" ? h
        : { ...h, value: h.value.replace("form-action 'self'", "form-action 'self' https://claude.ai https://chatgpt.com http://localhost:* http://127.0.0.1:*") }) },
    ];
  },
  // OAuth discovery documents for MCP clients (RFC 8414, RFC 9728).
  async rewrites() {
    return [
      { source: "/.well-known/oauth-authorization-server", destination: "/api/oauth/metadata/server" },
      { source: "/.well-known/oauth-authorization-server/:path*", destination: "/api/oauth/metadata/server" },
      { source: "/.well-known/oauth-protected-resource", destination: "/api/oauth/metadata/resource" },
      { source: "/.well-known/oauth-protected-resource/:path*", destination: "/api/oauth/metadata/resource" },
    ];
  },
};
export default config;
