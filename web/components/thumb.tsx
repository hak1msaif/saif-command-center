"use client";
import { ImageOff } from "lucide-react";
import { useState } from "react";
import { PlatformIcon } from "./platform";

/** Lazy thumbnail with a graceful fallback when a CDN link is missing or has expired. */
export function Thumb({ src, platform, alt = "", className = "", ratio = "9/16", label }: { src: string | null; platform: string; alt?: string; className?: string; ratio?: string; label?: string }) {
  const [failed, setFailed] = useState(false);
  const show = src && !failed;
  return (
    <div className={`relative overflow-hidden rounded-md bg-sidebar ring-1 ring-inset ring-line ${className}`} style={{ aspectRatio: ratio }}>
      {show ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} alt={alt} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} className="absolute inset-0 size-full object-cover" />
      ) : (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 text-faint" title={src ? "Thumbnail link expired; the daily catalog sync refreshes it" : "No thumbnail collected yet"}>
          {src ? <ImageOff className="size-4" aria-hidden /> : <PlatformIcon platform={platform} className="size-4 opacity-60" colored={false} />}
          {label && <span className="text-2xs">{label}</span>}
        </div>
      )}
    </div>
  );
}
