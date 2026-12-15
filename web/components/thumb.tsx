"use client";
import { ImageOff } from "lucide-react";
import { useState } from "react";
import { PlatformIcon } from "./platform";

/**
 * Lazy thumbnail. Tries the stored copy first (/api/media/thumb/<id>, kept by the worker because platform links expire),
 * then the platform link, then a labelled placeholder.
 */
export function Thumb({ id, src, platform, alt = "", className = "", ratio = "9/16", label }: { id?: string | null; src: string | null; platform: string; alt?: string; className?: string; ratio?: string; label?: string }) {
  const sources = [id ? `/api/media/thumb/${id}` : null, src].filter((x): x is string => !!x);
  const [i, setI] = useState(0);
  const cur = sources[i];
  return (
    <div className={`relative overflow-hidden rounded-md bg-sidebar ring-1 ring-inset ring-line ${className}`} style={{ aspectRatio: ratio }}>
      {cur ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img key={cur} src={cur} alt={alt} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setI((n) => n + 1)} className="absolute inset-0 size-full object-cover" />
      ) : (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 text-faint" title={src ? "No stored copy yet and the platform link has expired" : "No thumbnail available yet"}>
          {src ? <ImageOff className="size-4" aria-hidden /> : <PlatformIcon platform={platform} className="size-4 opacity-60" colored={false} />}
          {label && <span className="text-2xs">{label}</span>}
        </div>
      )}
    </div>
  );
}
