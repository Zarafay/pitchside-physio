import { PublishedContentProvider } from "../components/published-content";
import { PlatformShell } from "../components/platform";
import { NavigationProgress } from "../components/navigation-progress";
import type { Metadata } from "next";
import "@fontsource-variable/dm-sans";
import "@fontsource-variable/manrope";
import "./globals.css";
import "./product.css";
import "./admin.css";
import "./articles.css";
import "./home-information.css";
export const metadata: Metadata = {
  title: "Pitchside Physio | Cover for every game",
  icons: { icon: "/icon.png" },
  description:
    "Connect with qualified pitchside practitioners and discover sports cover opportunities across Ireland.",
};
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en-IE" data-scroll-behavior="smooth">
      <body>
        <NavigationProgress />
        <PublishedContentProvider>
          <PlatformShell>{children}</PlatformShell>
        </PublishedContentProvider>
      </body>
    </html>
  );
}
