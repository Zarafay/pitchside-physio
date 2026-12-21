import * as DocumentPicker from "expo-document-picker";
import { Directory, File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { randomUUID } from "expo-crypto";
import { Platform } from "react-native";
const root = () => new Directory(Paths.cache, "pitchside-private-case-files");
export async function clearTemporaryCaseFiles() {
  const d = root();
  if (d.exists) d.delete();
}
export async function chooseCaseFile() {
  const result = await DocumentPicker.getDocumentAsync({
    type: ["application/pdf", "image/png", "image/jpeg"],
    copyToCacheDirectory: true,
    multiple: false,
  });
  if (result.canceled) return null;
  const asset = result.assets[0],
    file = new File(asset.uri);
  try {
    if (!asset.size || asset.size > 10485760)
      throw Error("Choose a file up to 10 MB.");
    if (
      !["application/pdf", "image/png", "image/jpeg"].includes(
        asset.mimeType || "",
      )
    )
      throw Error("Choose a PDF, PNG or JPEG file.");
    return {
      name: asset.name,
      mime: asset.mimeType!,
      content: await file.base64(),
    };
  } finally {
    // Delete only the picker-created cache copy, never the user's source file.
    if (file.uri.startsWith(Paths.cache.uri) && file.exists) file.delete();
  }
}
export async function saveCaseFile(
  bytes: ArrayBuffer,
  name: string,
  mime: string,
  isCurrent: () => boolean,
) {
  const check = () => {
    if (!isCurrent())
      throw Error("Your session changed. Sign in to download this file again.");
  };
  check();
  if (Platform.OS === "android") {
    let destination: Directory;
    try {
      destination = await Directory.pickDirectoryAsync();
    } catch (e: any) {
      if (e?.code === "ERR_PICKER_CANCELLED") return "cancelled";
      throw e;
    }
    check();
    const file = destination.createFile(name, mime);
    try {
      await file.write(new Uint8Array(bytes));
      check();
      return "saved";
    } catch (error) {
      try {
        if (file.exists) file.delete();
      } catch {
        throw Error(
          "Saving failed. Remove the incomplete private file from your selected folder before retrying.",
        );
      }
      throw error;
    }
  }
  if (!(await Sharing.isAvailableAsync()))
    throw Error(
      "File sharing is unavailable. Download this file from the website.",
    );
  check();
  const d = new Directory(root(), randomUUID());
  d.create({ intermediates: true });
  const file = new File(d, name);
  try {
    file.create();
    await file.write(new Uint8Array(bytes));
    check();
    await Sharing.shareAsync(file.uri, {
      mimeType: mime,
      dialogTitle:
        mime === "text/csv"
          ? "Save financial ledger"
          : "Save private case evidence",
    });
    return "opened";
  } finally {
    if (d.exists) d.delete();
  }
}
