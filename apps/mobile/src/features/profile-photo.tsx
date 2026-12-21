import { useEffect, useState } from "react";
import { View, Text, Image, Pressable, Platform } from "react-native";
import * as DocumentPicker from "expo-document-picker";
import { File, Paths } from "expo-file-system";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
type Props = {
  request: Request;
  path?: string;
  editable?: boolean;
  initials?: string;
};
export function ProfilePhoto(props: Props) {
  return <PhotoBody key={props.path ?? "/v1/me/photo"} {...props} />;
}
function PhotoBody({
  request,
  path = "/v1/me/photo",
  editable = false,
  initials,
}: {
  request: Request;
  path?: string;
  editable?: boolean;
  initials?: string;
}) {
  const [photo, setPhoto] = useState<any>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    request(path)
      .then((d) => {
        if (active) setPhoto(d.photo);
      })
      .catch(() => {
        if (active) {
          setPhoto(null);
          setError("Photo unavailable.");
        }
      });
    return () => {
      active = false;
    };
  }, [path, request]);
  async function upload() {
    if (busy) return;
    setBusy(true);
    setError("");
    let temporary: File | null = null;
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: ["image/jpeg", "image/png", "image/webp"],
        copyToCacheDirectory: true,
        multiple: false,
      });
      if (result.canceled) return;
      const asset = result.assets[0];
      if (Platform.OS !== "web") {
        const picked = new File(asset.uri);
        if (picked.uri.startsWith(Paths.cache.uri)) temporary = picked;
      }
      if (!asset.size || asset.size > 4 * 1024 * 1024)
        throw new Error("Choose a photo up to 4 MB.");
      let content: string;
      if (Platform.OS === "web") {
        if (!asset.file) throw new Error("Could not read this photo.");
        content = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(",")[1]);
          reader.onerror = () => reject(new Error("Could not read photo."));
          reader.readAsDataURL(asset.file!);
        });
      } else {
        content = await new File(asset.uri).base64();
      }
      await request("/v1/me/photo", "POST", { content, mime: asset.mimeType });
      setPhoto((await request(path)).photo);
    } catch (e: any) {
      setError(e.message);
    } finally {
      // Only the picker-created cache copy is disposable, never the source.
      try {
        if (temporary?.exists) temporary.delete();
      } catch {}
      setBusy(false);
    }
  }
  if (!editable && !photo && !initials && !error) return null;
  return (
    <View style={{ gap: 10, paddingVertical: 12 }}>
      {!photo && !!initials && (
        <View
          style={{
            width: 80,
            height: 80,
            borderRadius: 40,
            backgroundColor: "#DDF275",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text style={{ fontSize: 26, fontWeight: "700", color: "#15211D" }}>
            {initials}
          </Text>
        </View>
      )}
      {photo && (
        <Image
          accessibilityLabel="Profile photo"
          source={{ uri: `data:${photo.mime};base64,${photo.content}` }}
          style={{ width: 96, height: 96, borderRadius: 48 }}
        />
      )}
      {editable && (
        <>
          <Text style={{ fontWeight: "700", fontSize: 18 }}>Profile photo</Text>
          <Text>
            Optional. Hidden from fixture requesters until payment confirms the
            booking. Ongoing-role advertisers can see it with your application.
          </Text>
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={upload}
            style={{ padding: 12, backgroundColor: "#e5f2eb", borderRadius: 8 }}
          >
            <Text>{busy ? "Checking photo…" : "Choose profile photo"}</Text>
          </Pressable>
          <Text>Still JPEG, PNG or WebP · up to 4 MB</Text>
          {photo && (
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={async () => {
                setBusy(true);
                setError("");
                try {
                  await request("/v1/me/photo/remove", "POST", {});
                  setPhoto(null);
                } catch (e: any) {
                  setError(e.message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              <Text>Remove photo</Text>
            </Pressable>
          )}
        </>
      )}
      {!!error && (
        <Text accessibilityRole="alert" style={{ color: "#a32e26" }}>
          {error}
        </Text>
      )}
    </View>
  );
}
