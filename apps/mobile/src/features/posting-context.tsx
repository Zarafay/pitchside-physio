import { useEffect, useState } from "react";
import { View, Text, Pressable } from "react-native";
type Request = (path: string, method?: string, body?: any) => Promise<any>;
export function PostingContext({
  request,
  value,
  onChange,
}: {
  request: Request;
  value: string;
  onChange: (id: string, name: string) => void;
}) {
  const [teams, setTeams] = useState<any[] | null>(null),
    [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    request("/v1/organisations/contexts")
      .then((d) => {
        if (active) setTeams(d);
      })
      .catch((e) => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
    };
  }, [request]);
  const choices = [
    {
      id: "personal",
      name: "Myself",
      role: "Personal request",
      can_post: true,
    },
    {
      id: "new-team",
      name: "A team",
      role: "Create a new team",
      can_post: true,
    },
    ...(teams ?? []),
  ];
  return (
    <View style={{ gap: 10 }}>
      <Text style={{ fontWeight: "700", fontSize: 18, color: "#193d30" }}>
        Who are you posting for?
      </Text>
      <Text>
        Your choice applies only to this request. You remain the initial payer
        and booking completer.
      </Text>
      {!teams && !error && <Text>Loading your teams…</Text>}
      {!!error && <Text accessibilityRole="alert">{error}</Text>}
      {choices.map((o) => (
        <Pressable
          key={o.id}
          accessibilityRole="radio"
          accessibilityState={{
            checked: value === o.id,
            disabled: !o.can_post,
          }}
          disabled={!o.can_post}
          onPress={() => onChange(o.id, o.name)}
          style={{
            padding: 14,
            borderWidth: value === o.id ? 2 : 1,
            borderColor: value === o.id ? "#15211D" : "#d7e2d6",
            borderRadius: 12,
            opacity: o.can_post ? 1 : 0.6,
            backgroundColor: "white",
          }}
        >
          <Text style={{ fontWeight: "600" }}>
            {o.name}
            {value === o.id ? " ✓" : ""}
          </Text>
          <Text>
            {o.role}
            {!o.can_post ? " · Posting requires owner or manager access" : ""}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}
