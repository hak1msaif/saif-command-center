"use client";
import { Play } from "lucide-react";
import { useState } from "react";
import { Thumb } from "../../../../components/thumb";

/** Thumbnail first; the platform's official embed player loads only when asked (no third-party requests until then). */
export function Preview({ id, embedUrl, thumb, platform }: { id: string; embedUrl: string | null; thumb: string | null; platform: string }) {
  const [on, setOn] = useState(false);
  if (on && embedUrl) {
    return <iframe src={embedUrl} title="Post preview" className="aspect-[9/16] w-full rounded-lg border border-line bg-black" allow="encrypted-media; picture-in-picture" loading="lazy" />;
  }
  return (
    <div className="relative">
      <Thumb id={id} src={thumb} platform={platform} className="w-full" />
      {embedUrl && (
        <button onClick={() => setOn(true)} className="absolute inset-0 flex items-center justify-center bg-black/0 hover:bg-black/30" aria-label="Load playable preview from the platform">
          <span className="flex items-center gap-1.5 rounded-full bg-black/70 px-3 py-1.5 text-xs font-medium text-white backdrop-blur"><Play className="size-3.5" /> Load preview</span>
        </button>
      )}
    </div>
  );
}
