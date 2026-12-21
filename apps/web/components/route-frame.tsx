"use client";
import { usePathname } from "next/navigation";
export function RouteFrame({ children }: { children: React.ReactNode }) {
  const path = usePathname();
  if (path === "/") return <>{children}</>;
  return <div className="product-pages">{children}</div>;
}
