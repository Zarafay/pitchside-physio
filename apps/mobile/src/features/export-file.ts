import { Directory, File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { Platform } from "react-native";
const directory = () => new Directory(Paths.cache, "pitchside-private-exports");
export async function clearTemporaryExport() {
  const d = directory();
  if (d.exists) d.delete();
}
export async function saveAccountExport(value: unknown) {
  // Android's share promise resolves when the chooser returns, potentially
  // before the receiver reads the file. Write into the chosen folder instead
  // of racing a receiver against deletion of a private cache file.
  await clearTemporaryExport();
  if (Platform.OS === "android") {
    let destination: Directory;
    try {
      destination = await Directory.pickDirectoryAsync();
    } catch (error: any) {
      if (error?.code === "ERR_PICKER_CANCELLED") return "cancelled";
      throw new Error("Could not open a save folder. Try again.");
    }
    let file: File;
    try {
      file = destination.createFile(
        "pitchside-account-export.json",
        "application/json",
      );
    } catch {
      throw new Error(
        "Could not create an export file. Please try another folder.",
      );
    }
    try {
      await file.write(JSON.stringify(value, null, 2));
      return "saved";
    } catch {
      try {
        file.delete();
      } catch {
        throw new Error(
          "The export could not be saved completely. Remove the incomplete pitchside-account-export file from your selected folder before retrying.",
        );
      }
      throw new Error(
        "The export could not be saved. Please try another folder.",
      );
    }
  }
  if (!(await Sharing.isAvailableAsync()))
    throw new Error(
      "File sharing is unavailable on this device. Use the website to download your export.",
    );
  const d = directory();
  d.create();
  const file = new File(d, "pitchside-account-export.json");
  try {
    file.create();
    await file.write(JSON.stringify(value, null, 2));
    await Sharing.shareAsync(file.uri, {
      mimeType: "application/json",
      UTI: "public.json",
      dialogTitle: "Save your private account export",
    });
    return "opened";
  } finally {
    await clearTemporaryExport();
  }
}
