"use client";
import { useEffect, useState } from "react";
import { Bell, BellOff, Send } from "lucide-react";
import { buttonCls } from "./ui";
import { sendTestAction, subscribeDevice, unsubscribeDevice } from "../app/(app)/alerts/actions";

function keyBytes(b64u: string): Uint8Array<ArrayBuffer> {
  const s = atob(b64u.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64u.length % 4)) % 4));
  const out = new Uint8Array(new ArrayBuffer(s.length));
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

const deviceLabel = () => {
  const ua = navigator.userAgent;
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : "Device";
  const br = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "browser";
  return `${os}, ${br}`;
};

/** Turns phone alerts on or off for this browser, and sends a test. The VAPID public key comes from the server. */
export function PushToggle({ publicKey }: { publicKey: string }) {
  const [state, setState] = useState<"checking" | "unsupported" | "ios_install" | "denied" | "off" | "on">("checking");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");

  useEffect(() => {
    (async () => {
      const ios = /iPhone|iPad/.test(navigator.userAgent);
      const installed = window.matchMedia("(display-mode: standalone)").matches || (navigator as unknown as { standalone?: boolean }).standalone === true;
      if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) { setState(ios && !installed ? "ios_install" : "unsupported"); return; }
      if (Notification.permission === "denied") { setState("denied"); return; }
      const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" });
      const sub = await reg.pushManager.getSubscription();
      setState(sub ? "on" : "off");
    })().catch(() => setState("unsupported"));
  }, []);

  async function turnOn() {
    setBusy(true); setMsg("");
    try {
      const perm = await Notification.requestPermission();
      if (perm !== "granted") { setState(perm === "denied" ? "denied" : "off"); return; }
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
      const r = await subscribeDevice(JSON.parse(JSON.stringify(sub)), deviceLabel());
      if (!r.ok) { await sub.unsubscribe(); setMsg(r.error ?? "Couldn't save this device."); return; }
      setState("on"); setMsg("Alerts are on for this device.");
    } catch (e) {
      setMsg(`Couldn't turn alerts on: ${(e as Error).message}`);
    } finally { setBusy(false); }
  }

  async function turnOff() {
    setBusy(true); setMsg("");
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) { await unsubscribeDevice(sub.endpoint); await sub.unsubscribe(); }
      setState("off"); setMsg("Alerts are off for this device.");
    } finally { setBusy(false); }
  }

  async function test() {
    setBusy(true); setMsg("");
    try {
      const r = await sendTestAction();
      setMsg(r.devices === 0 ? "No device has alerts on yet." : `Sent to ${r.sent} of ${r.devices} device${r.devices === 1 ? "" : "s"}${r.error ? ` (${r.error})` : ""}.`);
    } finally { setBusy(false); }
  }

  return (
    <div className="space-y-2" data-push-state={state}>
      {state === "checking" && <p className="text-sm text-muted">Checking this browser…</p>}
      {state === "unsupported" && <p className="text-sm text-muted">This browser can't receive web push alerts.</p>}
      {state === "ios_install" && (
        <p className="text-sm text-muted">On iPhone, alerts only work from the Home Screen app: tap Share, then <span className="text-ink">Add to Home Screen</span>, open SAIF from there and come back to this page.</p>
      )}
      {state === "denied" && <p className="text-sm text-muted">Notifications are blocked for this site. Allow them in the browser or phone settings, then reload.</p>}
      <div className="flex flex-wrap gap-2">
        {state === "off" && <button onClick={turnOn} disabled={busy} className={buttonCls("primary")}><Bell className="size-4" /> Turn on alerts on this device</button>}
        {state === "on" && <button onClick={turnOff} disabled={busy} className={buttonCls("secondary")}><BellOff className="size-4" /> Turn off on this device</button>}
        {(state === "on" || state === "off") && <button onClick={test} disabled={busy} className={buttonCls("secondary")}><Send className="size-4" /> Send a test alert</button>}
      </div>
      {msg && <p className="text-xs text-muted" role="status">{msg}</p>}
    </div>
  );
}
