import { Navigate, Outlet } from "react-router-dom";
import { useAuth } from "../lib/useAuth";

function FullScreenSpinner() {
  return (
    <div className="flex min-h-screen items-center justify-center" style={{ background: "var(--bg)" }}>
      <div className="h-8 w-8 animate-spin rounded-full border-2 " style={{ borderColor: "var(--border-strong)", borderTopColor: "var(--accent)" }} />
    </div>
  );
}

export function RequireAuth() {
  const { user, loading } = useAuth();
  if (loading) return <FullScreenSpinner />;
  if (!user) return <Navigate to="/login" replace />;
  return <Outlet />;
}

export function RequireAdmin() {
  const { user, loading } = useAuth();
  if (loading) return <FullScreenSpinner />;
  if (!user) return <Navigate to="/login" replace />;
  if (user.role !== "ADMIN") return <Navigate to="/dashboard" replace />;
  return <Outlet />;
}
