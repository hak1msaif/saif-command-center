"use client";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Upload, X } from "lucide-react";
import { Sha256 } from "../lib/sha256";
import { buttonCls, cx } from "./ui";

const ACCEPT = ".mov,.mp4,.m4v,.m4a,.wav,.jpg,.jpeg,.png";
const CONCURRENCY = 3;
const HASH_SLICE = 4 * 1024 * 1024;

type Phase = "idle" | "uploading" | "finishing" | "done" | "error";
interface Link { url: string; size: number; expires: number }

async function api<T>(url: string, body: unknown, method = "POST"): Promise<T> {
  const res = await fetch(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error ?? `Request failed (${res.status})`);
  return json as T;
}

/** PUT one part straight to the bucket, reporting bytes sent. Resolves with the HTTP status. */
function putPart(url: string, blob: Blob, onBytes: (n: number) => void, xhrs: Set<XMLHttpRequest>): Promise<number> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhrs.add(xhr);
    xhr.open("PUT", url);
    xhr.upload.onprogress = (e) => onBytes(e.loaded);
    xhr.onload = () => { xhrs.delete(xhr); resolve(xhr.status); };
    xhr.onerror = () => { xhrs.delete(xhr); resolve(0); };
    xhr.onabort = () => { xhrs.delete(xhr); resolve(-1); };
    xhr.send(blob);
  });
}

const fmtBytes = (n: number) => n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GB` : `${(n / 1024 ** 2).toFixed(1)} MB`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Sends a take's file from this phone or computer straight to the footage bucket, in 64 MB parts, three at a time. A lost
 * connection retries the part; closing the page and picking the same file again carries on from the parts already stored.
 * The file's SHA-256 is worked out here while it uploads, and the server checks the stored copy against it afterwards.
 */
export function FootageUpload({ code, takeId = null, takeName, label = "Upload file", purpose = "take_footage" }:
  { code: string; takeId?: string | null; takeName: string; label?: string; purpose?: "take_footage" | "final_edit" }) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [file, setFile] = useState<File | null>(null);
  const [sent, setSent] = useState(0);
  const [hashed, setHashed] = useState(0);
  const [note, setNote] = useState<string | null>(null);
  const stop = useRef(false);
  const xhrs = useRef(new Set<XMLHttpRequest>());
  const uploadId = useRef<string | null>(null);

  useEffect(() => {
    if (phase !== "uploading" && phase !== "finishing") return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    let lock: { release: () => Promise<void> } | null = null;
    (navigator as Navigator & { wakeLock?: { request: (t: "screen") => Promise<{ release: () => Promise<void> }> } }).wakeLock?.request("screen").then((l) => { lock = l; }).catch(() => {});
    return () => { window.removeEventListener("beforeunload", warn); lock?.release().catch(() => {}); };
  }, [phase]);

  async function hashFile(f: File): Promise<string> {
    const h = new Sha256();
    for (let at = 0; at < f.size; at += HASH_SLICE) {
      if (stop.current) throw new Error("Cancelled");
      h.update(new Uint8Array(await f.slice(at, at + HASH_SLICE).arrayBuffer()));
      setHashed(Math.min(f.size, at + HASH_SLICE));
    }
    return h.hex();
  }

  async function run(f: File) {
    stop.current = false;
    setFile(f); setPhase("uploading"); setSent(0); setHashed(0); setNote(null);
    try {
      const start = await api<{ upload: { id: string; partSize: number; partCount: number }; doneParts: number[]; resumed: boolean }>(
        "/api/uploads", { code, takeId, purpose, fileName: f.name, bytes: f.size, modifiedMs: f.lastModified });
      const { id, partSize, partCount } = start.upload;
      uploadId.current = id;
      const sizeOf = (n: number) => (n < partCount ? partSize : f.size - partSize * (partCount - 1));
      const done = new Set(start.doneParts);
      let base = [...done].reduce((s, n) => s + sizeOf(n), 0);
      const inFlight = new Map<number, number>();
      const show = () => setSent(base + [...inFlight.values()].reduce((s, v) => s + v, 0));
      show();
      if (start.resumed && done.size) setNote(`Carrying on: ${done.size} of ${partCount} parts were already stored.`);

      const hashing = hashFile(f);
      const todo = Array.from({ length: partCount }, (_, i) => i + 1).filter((n) => !done.has(n));
      const links = new Map<number, Link>();
      let linking: Promise<void> | null = null;
      const fetchLinks = async (from: number) => {
        const want = todo.slice(todo.indexOf(from)).filter((n) => !done.has(n) && !inFlight.has(n)).slice(0, 20);
        if (!want.includes(from)) want.unshift(from);
        const r = await api<{ expiresAt: string; parts: Array<{ partNumber: number; url: string; size: number }> }>(`/api/uploads/${id}/parts`, { parts: want.slice(0, 20) });
        const exp = new Date(r.expiresAt).getTime();
        for (const p of r.parts) links.set(p.partNumber, { url: p.url, size: p.size, expires: exp });
      };
      const linkFor = async (n: number) => {
        for (let i = 0; i < 3; i++) {
          const l = links.get(n);
          if (l && l.expires - Date.now() > 120_000) return l;
          linking ??= fetchLinks(n).finally(() => { linking = null; });
          await linking;
        }
        throw new Error("Couldn't get an upload link");
      };

      let next = 0;
      const worker = async () => {
        while (!stop.current && next < todo.length) {
          const n = todo[next++]!;
          for (let attempt = 0; ; attempt++) {
            const l = await linkFor(n);
            inFlight.set(n, 0);
            const status = await putPart(l.url, f.slice((n - 1) * partSize, (n - 1) * partSize + sizeOf(n)), (b) => { inFlight.set(n, b); show(); }, xhrs.current);
            inFlight.delete(n);
            if (status >= 200 && status < 300) { done.add(n); base += sizeOf(n); show(); break; }
            if (status === -1 || stop.current) return;
            if (status === 403) links.delete(n); // link expired or refused: get a fresh one
            if (attempt >= 6) throw new Error(`Part ${n} kept failing (${status || "no connection"}). Pick the same file again to carry on.`);
            setNote(`Connection trouble on part ${n}; retrying…`);
            await sleep(Math.min(30_000, 1000 * 2 ** attempt));
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, todo.length) }, worker));
      if (stop.current) return;
      setNote(null);
      const sha256 = await hashing;
      setPhase("finishing");
      await api(`/api/uploads/${id}/complete`, { code, sha256 });
      setPhase("done");
      router.refresh();
    } catch (e) {
      if (stop.current) return;
      setPhase("error");
      setNote((e as Error).message);
    }
  }

  async function cancel() {
    stop.current = true;
    for (const x of xhrs.current) x.abort();
    if (uploadId.current) await api(`/api/uploads/${uploadId.current}`, {}, "DELETE").catch(() => {});
    uploadId.current = null;
    setPhase("idle"); setFile(null); setNote("Upload cancelled.");
  }

  const pct = file && file.size ? Math.floor((sent / file.size) * 100) : 0;
  const hashPct = file && file.size ? Math.floor((hashed / file.size) * 100) : 0;
  const busy = phase === "uploading" || phase === "finishing";

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <input ref={input} type="file" accept={purpose === "final_edit" ? ".mp4,.mov" : ACCEPT} className="hidden" aria-label={purpose === "final_edit" ? `Finished edit for ${takeName}` : `Footage file for ${takeName}`}
        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void run(f); }} />
      {!busy && phase !== "done" && (
        <button type="button" className={cx(buttonCls("secondary"), "self-start")} onClick={() => input.current?.click()}>
          <Upload className="size-3.5" /> {phase === "error" ? "Pick the file again" : label}
        </button>
      )}
      {busy && file && (
        <div className="w-56 max-w-full">
          <div className="flex items-center justify-between gap-2 text-2xs text-muted">
            <span className="truncate" title={file.name}>{file.name}</span>
            <button type="button" onClick={cancel} className="inline-flex items-center text-faint hover:text-bad" aria-label="Cancel upload"><X className="size-3.5" /></button>
          </div>
          <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-line" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Upload progress">
            <div className="h-full bg-accent transition-[width]" style={{ width: `${pct}%` }} />
          </div>
          <p className="mt-0.5 text-2xs text-faint">
            {phase === "finishing" ? "Saving…" : `${fmtBytes(sent)} of ${fmtBytes(file.size)} · ${pct}%`}
            {phase === "uploading" && hashPct < 100 ? ` · checking ${hashPct}%` : ""}
          </p>
          <p className="text-2xs text-faint">Keep this page open until it finishes.</p>
        </div>
      )}
      {phase === "done" && <span className="text-2xs text-good">Uploaded. The server is double-checking the file.</span>}
      {note && <span className={cx("text-2xs", phase === "error" ? "text-bad" : "text-muted")}>{note}</span>}
    </div>
  );
}
