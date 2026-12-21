import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  platform: { OS: "android" },
  pick: vi.fn(),
  createFile: vi.fn(),
  createDirectory: vi.fn(),
  clear: vi.fn(),
  create: vi.fn(),
  write: vi.fn(),
  remove: vi.fn(),
  available: vi.fn(),
  share: vi.fn(),
}));
vi.mock("react-native", () => ({ Platform: mocks.platform }));
vi.mock("expo-sharing", () => ({
  isAvailableAsync: mocks.available,
  shareAsync: mocks.share,
}));
vi.mock("expo-file-system", () => ({
  Paths: { cache: "file:///private/cache" },
  Directory: class {
    static pickDirectoryAsync = mocks.pick;
    exists = true;
    create = mocks.createDirectory;
    delete = mocks.clear;
  },
  File: class {
    uri =
      "file:///private/cache/pitchside-private-exports/pitchside-account-export.json";
    create = mocks.create;
    write = mocks.write;
  },
}));
import { saveAccountExport } from "../src/features/export-file.ts";

describe("native private export file lifecycle", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.platform.OS = "android";
    mocks.pick.mockResolvedValue({ createFile: mocks.createFile });
    mocks.createFile.mockReturnValue({
      write: mocks.write,
      delete: mocks.remove,
    });
    mocks.available.mockResolvedValue(true);
    mocks.write.mockResolvedValue(undefined);
    mocks.share.mockResolvedValue(undefined);
  });
  it("saves Android JSON only after folder selection without using a share receiver or cache", async () => {
    const data = { account_id: "synthetic", sections: { profile: [] } };
    await expect(saveAccountExport(data)).resolves.toBe("saved");
    expect(mocks.clear).toHaveBeenCalledOnce();
    expect(mocks.createFile).toHaveBeenCalledWith(
      "pitchside-account-export.json",
      "application/json",
    );
    expect(mocks.write).toHaveBeenCalledWith(JSON.stringify(data, null, 2));
    expect(mocks.share).not.toHaveBeenCalled();
    expect(mocks.createDirectory).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });
  it("cancellation never creates or writes a file", async () => {
    mocks.pick.mockRejectedValue({ code: "ERR_PICKER_CANCELLED" });
    await expect(saveAccountExport({})).resolves.toBe("cancelled");
    expect(mocks.createFile).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
  });
  it("picker failure is not reported as cancellation or success", async () => {
    mocks.pick.mockRejectedValue(new Error("permission failure"));
    await expect(saveAccountExport({})).rejects.toThrow(
      "Could not open a save folder",
    );
    expect(mocks.createFile).not.toHaveBeenCalled();
  });
  it("failed writes remove only the newly created incomplete file", async () => {
    mocks.write.mockRejectedValue(new Error("storage full"));
    await expect(saveAccountExport({})).rejects.toThrow(
      "Please try another folder",
    );
    expect(mocks.remove).toHaveBeenCalledOnce();
  });
  it("folder write access failure neither writes nor deletes another file", async () => {
    mocks.createFile.mockImplementation(() => {
      throw new Error("private provider URI");
    });
    await expect(saveAccountExport({})).rejects.toThrow(
      "Could not create an export file",
    );
    expect(mocks.write).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
  });
  it("failed cleanup tells the user to remove the incomplete selected-folder copy", async () => {
    mocks.write.mockRejectedValue(new Error("storage full"));
    mocks.remove.mockImplementation(() => {
      throw new Error("permission revoked");
    });
    await expect(saveAccountExport({})).rejects.toThrow(
      "Remove the incomplete pitchside-account-export",
    );
  });
  it("iOS keeps its private file until native sharing finishes and then removes it", async () => {
    mocks.platform.OS = "ios";
    let finish!: () => void;
    mocks.share.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const saving = saveAccountExport({ private: "synthetic" });
    await vi.waitFor(() => expect(mocks.share).toHaveBeenCalledOnce());
    expect(mocks.clear).toHaveBeenCalledTimes(1);
    finish();
    await expect(saving).resolves.toBe("opened");
    expect(mocks.clear).toHaveBeenCalledTimes(2);
    expect(mocks.pick).not.toHaveBeenCalled();
  });
  it("iOS sharing failures still delete the cache file", async () => {
    mocks.platform.OS = "ios";
    mocks.share.mockRejectedValue(new Error("share failed"));
    await expect(saveAccountExport({})).rejects.toThrow("share failed");
    expect(mocks.clear).toHaveBeenCalledTimes(2);
  });
  it("iOS write failures clean the cache without opening sharing", async () => {
    mocks.platform.OS = "ios";
    mocks.write.mockRejectedValue(new Error("storage full"));
    await expect(saveAccountExport({})).rejects.toThrow("storage full");
    expect(mocks.share).not.toHaveBeenCalled();
    expect(mocks.clear).toHaveBeenCalledTimes(2);
  });
  it("unsupported sharing does not write a file", async () => {
    mocks.platform.OS = "ios";
    mocks.available.mockResolvedValue(false);
    await expect(saveAccountExport({})).rejects.toThrow(
      "File sharing is unavailable",
    );
    expect(mocks.write).not.toHaveBeenCalled();
  });
});
