import { PushLifecycle } from "../components/push-lifecycle";
import { Stack } from "expo-router";
import { SessionProvider, useSession } from "../components/session";
import {
  ActivityIndicator,
  View,
  Text,
  Pressable,
  StyleSheet,
} from "react-native";
import { useState } from "react";
function SessionNavigation() {
  const {
    restored,
    generation,
    storageIssue,
    retryStorage,
    notice,
    dismissNotice,
  } = useSession();
  const [retrying, setRetrying] = useState(false);
  const [publicHome, setPublicHome] = useState(false);
  if ((!restored || storageIssue) && publicHome)
    return (
      <View style={s.screen}>
        <Text style={s.title}>Your game. Our care.</Text>
        <Text style={s.body}>
          Welcome to Pitchside Physio. Find sports cover and manage your match
          days.
        </Text>
        <Text style={s.body}>
          Your account stays locked until secure storage is available.
        </Text>
        <Pressable
          accessibilityRole="button"
          style={s.button}
          onPress={() => {
            setPublicHome(false);
            void retryStorage();
          }}
        >
          <Text style={s.buttonText}>Retry account access</Text>
        </Pressable>
      </View>
    );
  if (!restored)
    return (
      <View style={s.screen}>
        <ActivityIndicator accessibilityLabel="Restoring your session" />
        <Pressable
          accessibilityRole="button"
          style={s.button}
          onPress={() => setPublicHome(true)}
        >
          <Text style={s.buttonText}>Back to home</Text>
        </Pressable>
      </View>
    );
  if (storageIssue)
    return (
      <View style={s.screen}>
        <Pressable
          accessibilityRole="button"
          style={s.button}
          onPress={() => setPublicHome(true)}
        >
          <Text style={s.buttonText}>Back to home</Text>
        </Pressable>
        <Text style={s.title}>Your account is locked on this device.</Text>
        <Text style={s.body}>
          {storageIssue === "restore"
            ? "We couldn't read your saved sign-in. Unlock your device and retry."
            : "We couldn't safely update your saved sign-in. Retry to clear it before signing in again."}
        </Text>
        <Pressable
          accessibilityRole="button"
          disabled={retrying}
          style={s.button}
          onPress={() => {
            setRetrying(true);
            void retryStorage().finally(() => setRetrying(false));
          }}
        >
          <Text style={s.buttonText}>
            {retrying ? "Retrying…" : "Retry secure storage"}
          </Text>
        </Pressable>
      </View>
    );
  return (
    <View style={{ flex: 1 }}>
      {!!notice && (
        <View accessibilityRole="alert" style={s.notice}>
          <Text style={s.body}>{notice}</Text>
          <Pressable accessibilityRole="button" onPress={dismissNotice}>
            <Text style={s.dismiss}>Dismiss</Text>
          </Pressable>
        </View>
      )}
      <PushLifecycle key={`push-${generation}`} />
      <Stack key={generation} screenOptions={{ headerShown: false }} />
    </View>
  );
}
export default function RootLayout() {
  return (
    <SessionProvider>
      <SessionNavigation />
    </SessionProvider>
  );
}
const s = StyleSheet.create({
  screen: {
    flex: 1,
    justifyContent: "center",
    padding: 24,
    backgroundColor: "#f4f6f1",
  },
  title: {
    fontSize: 28,
    fontWeight: "700",
    color: "#163c2d",
    marginBottom: 16,
  },
  body: { fontSize: 16, lineHeight: 24, color: "#304a3c" },
  button: {
    padding: 18,
    backgroundColor: "#166546",
    borderRadius: 12,
    marginTop: 24,
  },
  buttonText: { color: "white", fontWeight: "700", textAlign: "center" },
  notice: { backgroundColor: "#eceede", padding: 16, paddingTop: 40 },
  dismiss: { color: "#166546", fontWeight: "700", paddingTop: 8 },
});
