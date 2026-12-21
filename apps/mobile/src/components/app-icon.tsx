import Svg, { Path, Circle } from "react-native-svg";
const paths = {
  bookmark: "M6 3h12v18l-6-4-6 4Z",
  filter: "M3 6h6m4 0h8M3 12h12m4 0h2M3 18h3m4 0h11M9 3v6m6 0v6M6 15v6",
  profile: "M20 21v-2a7 7 0 0 0-14 0v2M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z",
  home: "M3 10 12 3l9 7v11h-6v-7H9v7H3Z",
  search: "m16 16 5 5",
  calendar: "M4 5h16v16H4ZM4 10h16M8 3v4m8-4v4",
  message: "M4 4h16v13H9l-5 4Z",
  bell: "M5 17h14l-2-4V9a5 5 0 0 0-10 0v4ZM10 21h4",
  back: "m14 5-7 7 7 7",
  arrow: "M4 12h16m-6-6 6 6-6 6",
} as const;
export type AppIconName = keyof typeof paths;
export function AppIcon({
  name,
  size = 22,
  color = "#15211D",
}: {
  name: AppIconName;
  size?: number;
  color?: string;
}) {
  return (
    <Svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <Path d={paths[name]} />
      {name === "search" && <Circle cx="10" cy="10" r="7" />}
    </Svg>
  );
}
