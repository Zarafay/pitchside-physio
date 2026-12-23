import { LoaderCircle } from "lucide-react";

export default function RouteLoading() {
  return (
    <div className="empty route-loading" role="status">
      <LoaderCircle className="spin" aria-hidden />
      <p>Loading page…</p>
    </div>
  );
}
