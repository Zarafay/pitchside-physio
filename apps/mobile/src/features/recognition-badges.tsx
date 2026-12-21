import { useEffect, useState } from "react";
import type { RecognitionBadge } from "@pitchside/contracts/recognition";
import { View, Text } from "react-native";
export function RecognitionBadges({
  request,
}: {
  request: (path: string) => Promise<any>;
}) {
  const [items, setItems] = useState<RecognitionBadge[]>([]);
  useEffect(() => {
    let live = true;
    request("/v1/me/badges")
      .then((v) => {
        if (live) setItems(v);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [request]);
  return <RecognitionBadgeList items={items} />;
}

export function RecognitionBadgeList({
  items = [],
}: {
  items?: RecognitionBadge[];
}) {
  if (!items.length) return null;
  return (
    <View
      accessibilityLabel="Recognition badges"
      style={{ gap: 8, marginVertical: 12 }}
    >
      <Text style={{ fontWeight: "700" }}>Community recognition</Text>
      <Text>
        Recognition of platform activity. Credentials are reviewed separately.
      </Text>
      {items.map((b) => (
        <View
          key={b.name}
          style={{ backgroundColor: "#edf5d2", padding: 12, borderRadius: 10 }}
        >
          <Text style={{ fontWeight: "600" }}>{b.name}</Text>
          <Text>{b.description}</Text>
        </View>
      ))}
    </View>
  );
}
