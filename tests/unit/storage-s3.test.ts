import { describe, expect, it } from "vitest";
import { keyFromUri, presign, s3Uri, signHeaders, storageFromEnv, uriEncode, type StorageConfig } from "../../src/storage/s3.ts";

// AWS's published Signature Version 4 examples (S3 docs: "Authenticating Requests ... Examples").
const aws: StorageConfig = {
  accessKey: "AKIAIOSFODNN7EXAMPLE", secretKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  bucket: "examplebucket", region: "us-east-1", endpoint: "https://s3.amazonaws.com", pathStyle: false, prefix: "",
};
const at = new Date("2013-05-24T00:00:00Z");

describe("S3 signing", () => {
  it("matches AWS's presigned URL example", () => {
    const url = presign(aws, { method: "GET", key: "test.txt", expiresIn: 86400, now: at });
    expect(url).toBe("https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
  });

  it("matches AWS's header-signed GET example", () => {
    const { headers } = signHeaders(aws, { method: "GET", key: "test.txt", headers: { range: "bytes=0-9" }, now: at });
    expect(headers.authorization).toBe("AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
  });

  it("encodes keys the way SigV4 wants and keeps the prefix", () => {
    expect(uriEncode("raw/a b+c~é.mov", true)).toBe("raw/a%20b%2Bc~%C3%A9.mov");
    const cfg = { ...aws, endpoint: "https://nyc3.digitaloceanspaces.com", bucket: "saif-media", region: "nyc3", prefix: "staging/" };
    const url = presign(cfg, { method: "PUT", key: "raw/x.mov", query: { partNumber: "3", uploadId: "u/1" }, expiresIn: 3600, now: at });
    expect(url.startsWith("https://saif-media.nyc3.digitaloceanspaces.com/staging/raw/x.mov?X-Amz-Algorithm")).toBe(true);
    expect(url).toContain("partNumber=3&uploadId=u%2F1");
    expect(s3Uri(cfg, "raw/x.mov")).toBe("s3://saif-media/staging/raw/x.mov");
    expect(keyFromUri(cfg, "s3://saif-media/staging/raw/x.mov")).toBe("staging/raw/x.mov");
    expect(keyFromUri(cfg, "gdrive://abc")).toBeNull();
  });

  it("reads settings from the environment and stays off without a key", () => {
    expect(storageFromEnv({})).toBeNull();
    const c = storageFromEnv({ SPACES_KEY: "k", SPACES_SECRET: "s", SPACES_PREFIX: "/staging" })!;
    expect(c).toMatchObject({ bucket: "saif-media", region: "nyc3", endpoint: "https://nyc3.digitaloceanspaces.com", prefix: "staging/", pathStyle: false });
  });
});
