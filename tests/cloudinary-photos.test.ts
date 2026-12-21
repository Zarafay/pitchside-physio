import { describe, expect, it, vi } from "vitest";
import { randomUUID, createHash } from "node:crypto";
import {
  CloudinaryPhotoStore,
  type MediaTransport,
} from "../apps/api/src/cloudinary-photos.ts";
const credentials = {
  cloud_name: "synthetic",
  api_key: "123456789",
  api_secret: "offline-secret-never-real",
};
const id = `pitchside/private-photos/${randomUUID()}`;
const bytes = Buffer.from([255, 216, 255, 217]);
const hash = createHash("sha256").update(bytes).digest("hex");
const asset = {
  public_id: id,
  asset_id: "a".repeat(32),
  resource_type: "image",
  type: "authenticated",
  format: "jpg",
  secure_url: "https://must-not-return.example/photo",
};
describe("Cloudinary authenticated photo contract (offline transport only)", () => {
  it("signs server-controlled immutable authenticated uploads without publishing URLs or secrets", async () => {
    const transport = vi
      .fn<MediaTransport>()
      .mockResolvedValue(Response.json(asset));
    const store = new CloudinaryPhotoStore(credentials, transport);
    expect(await store.upload(id, bytes)).toEqual({
      publicId: id,
      assetId: asset.asset_id,
    });
    const [url, options] = transport.mock.calls[0];
    expect(url).toBe("https://api.cloudinary.com/v1_1/synthetic/image/upload");
    expect(options.redirect).toBe("error");
    expect(options.signal).toBeInstanceOf(AbortSignal);
    const form = options.body as FormData;
    expect(form.get("type")).toBe("authenticated");
    expect(form.get("overwrite")).toBe("false");
    expect(form.get("public_id")).toBe(id);
    expect(form.get("signature")).toMatch(/^[a-f0-9]{64}$/);
    expect(form.has("api_secret")).toBe(false);
    expect(await (form.get("file") as Blob).arrayBuffer()).toEqual(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    );
    const signed = [...form.entries()]
      .filter(([k]) => !["file", "signature", "api_key"].includes(k))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join("&");
    expect(form.get("signature")).toBe(
      createHash("sha256")
        .update(signed + credentials.api_secret)
        .digest("hex"),
    );
  });
  it("reads through a short-lived signed server request and checks the stored digest", async () => {
    const transport = vi
      .fn<MediaTransport>()
      .mockImplementation(async () => new Response(new Uint8Array(bytes)));
    const store = new CloudinaryPhotoStore(credentials, transport);
    expect(await store.read(id, hash)).toEqual(bytes);
    const [url, options] = transport.mock.calls[0],
      parsed = new URL(url);
    expect(parsed.origin).toBe("https://api.cloudinary.com");
    expect(parsed.pathname).toBe("/v1_1/synthetic/image/download");
    expect(parsed.searchParams.get("type")).toBe("authenticated");
    expect(parsed.searchParams.get("public_id")).toBe(id);
    expect(
      Number(parsed.searchParams.get("expires_at")) -
        Math.floor(Date.now() / 1000),
    ).toBeGreaterThanOrEqual(58);
    expect(parsed.searchParams.get("signature")).toMatch(/^[a-f0-9]{64}$/);
    expect(url).not.toContain(credentials.api_secret);
    expect(options.redirect).toBe("error");
    await expect(store.read(id, "0".repeat(64))).rejects.toThrow("integrity");
  });
  it("invalidates private assets and treats already-removed objects as idempotent", async () => {
    const transport = vi
      .fn<MediaTransport>()
      .mockResolvedValueOnce(Response.json({ result: "ok" }))
      .mockResolvedValueOnce(Response.json({ result: "not found" }));
    const store = new CloudinaryPhotoStore(credentials, transport);
    await store.remove(id);
    await store.remove(id);
    for (const [url, options] of transport.mock.calls) {
      expect(url).toBe(
        "https://api.cloudinary.com/v1_1/synthetic/image/destroy",
      );
      expect((options.body as FormData).get("type")).toBe("authenticated");
      expect((options.body as FormData).get("invalidate")).toBe("true");
    }
  });
  it("rejects foreign references, bad credentials, oversized photos and mismatched provider identities", async () => {
    const transport = vi
      .fn<MediaTransport>()
      .mockResolvedValue(Response.json({ ...asset, type: "upload" }));
    expect(
      () =>
        new CloudinaryPhotoStore(
          { ...credentials, cloud_name: "host/path" },
          transport,
        ),
    ).toThrow();
    const store = new CloudinaryPhotoStore(credentials, transport);
    await expect(
      store.upload("https://attacker.example", bytes),
    ).rejects.toThrow("Invalid prepared");
    await expect(store.read("../../other", hash)).rejects.toThrow(
      "Invalid photo",
    );
    await expect(store.remove("other/photo")).rejects.toThrow("Invalid photo");
    await expect(store.upload(id, Buffer.alloc(262145))).rejects.toThrow(
      "Invalid prepared",
    );
    expect(transport).not.toHaveBeenCalled();
    await expect(store.upload(id, bytes)).rejects.toThrow(
      "Unexpected media provider asset",
    );
  });
  it("bounds responses and replaces provider exceptions with safe errors", async () => {
    for (const response of [
      new Response("secret detail", { status: 500 }),
      new Response("x".repeat(65537)),
      new Response("not json"),
    ]) {
      const store = new CloudinaryPhotoStore(credentials, async () => response);
      await expect(store.upload(id, bytes)).rejects.toThrow(
        /Media provider request failed|Invalid media provider response/,
      );
    }
    const store = new CloudinaryPhotoStore(credentials, async () => {
      throw new Error(credentials.api_secret);
    });
    await expect(store.read(id, hash)).rejects.toThrow(
      "Media provider request failed.",
    );
  });
});
