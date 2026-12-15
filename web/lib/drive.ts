// Google Drive links for footage. Nothing is uploaded to the Command Center: a take points at a file in the shared Drive folder,
// and SAIF Studio reads it there with its read-only service account. We only parse and store the file id; we do not call Drive,
// so a link is "linked, not checked" until Studio (or a later Drive check) confirms the file and its sha256.

const ID = /^[A-Za-z0-9_-]{20,200}$/;

export type DriveParse = { ok: true; fileId: string } | { ok: false; reason: string };

/** Accepts the share/view links Drive gives for one file, or a bare file id. Folder links are refused: a take is one file. */
export function parseDriveFileLink(input: string): DriveParse {
  const raw = input.trim();
  if (!raw) return { ok: false, reason: "Paste the Google Drive link to the file" };
  if (ID.test(raw)) return { ok: true, fileId: raw };

  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, reason: "That isn't a link. Copy the link from Drive's Share button" };
  }
  if (u.protocol !== "https:" || !["drive.google.com", "docs.google.com"].includes(u.hostname)) {
    return { ok: false, reason: "Only Google Drive links are accepted (drive.google.com)" };
  }
  if (/\/folders\//.test(u.pathname) || /\/drive\/(u\/\d+\/)?(my-drive|folders|shared-with-me)/.test(u.pathname)) {
    return { ok: false, reason: "That is a folder link. Open the video file in Drive and copy its link" };
  }
  const fromPath = u.pathname.match(/\/(?:file\/)?d\/([A-Za-z0-9_-]+)/)?.[1];
  const fromQuery = u.searchParams.get("id");
  const id = fromPath ?? fromQuery;
  if (!id || !ID.test(id)) return { ok: false, reason: "Couldn't find a file id in that link. Copy the link from Drive's Share button" };
  return { ok: true, fileId: id };
}

export const driveUri = (fileId: string) => `gdrive://${fileId}`;

/** The Drive page for a stored gdrive:// uri, or null for anything else. */
export function driveViewUrl(uri: string | null | undefined): string | null {
  const id = uri?.startsWith("gdrive://") ? uri.slice("gdrive://".length) : null;
  return id && ID.test(id) ? `https://drive.google.com/file/d/${id}/view` : null;
}
