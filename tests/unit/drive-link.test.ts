import { describe, expect, it } from "vitest";

// web/ is a separate Next.js package with its own compiler settings, so it is loaded by a computed path (kept out of this typecheck).
type Drive = {
  parseDriveFileLink: (s: string) => { ok: true; fileId: string } | { ok: false; reason: string };
  driveUri: (id: string) => string;
  driveViewUrl: (uri: string | null | undefined) => string | null;
};
const load = async () => (await import(new URL("../../web/lib/drive.ts", import.meta.url).href)) as Drive;

const ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz_0123-";

describe("Google Drive footage links", () => {
  it("reads the file id from the link shapes Drive hands out", async () => {
    const d = await load();
    for (const link of [
      `https://drive.google.com/file/d/${ID}/view?usp=sharing`,
      `https://drive.google.com/file/d/${ID}/view?usp=drive_link`,
      `https://drive.google.com/file/d/${ID}`,
      `https://drive.google.com/open?id=${ID}`,
      `https://drive.google.com/uc?id=${ID}&export=download`,
      `  ${ID}  `,
    ]) {
      expect(d.parseDriveFileLink(link), link).toEqual({ ok: true, fileId: ID });
    }
  });

  it("refuses folders, other sites, plain http and junk", async () => {
    const d = await load();
    for (const link of [
      "",
      `https://drive.google.com/drive/folders/${ID}`,
      `https://drive.google.com/drive/u/0/folders/${ID}`,
      "https://drive.google.com/drive/my-drive",
      `https://example.com/file/d/${ID}/view`,
      `http://drive.google.com/file/d/${ID}/view`,
      `https://drive.google.com.evil.test/file/d/${ID}/view`,
      "https://drive.google.com/file/d/short/view",
      "not a link at all",
      "javascript:alert(1)",
    ]) {
      expect(d.parseDriveFileLink(link).ok, link).toBe(false);
    }
  });

  it("stores gdrive:// uris and turns only those back into Drive pages", async () => {
    const d = await load();
    expect(d.driveUri(ID)).toBe(`gdrive://${ID}`);
    expect(d.driveViewUrl(`gdrive://${ID}`)).toBe(`https://drive.google.com/file/d/${ID}/view`);
    expect(d.driveViewUrl("s3://bucket/x.mp4")).toBeNull();
    expect(d.driveViewUrl("gdrive://bad id")).toBeNull();
    expect(d.driveViewUrl(null)).toBeNull();
  });
});
