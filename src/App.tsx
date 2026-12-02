import { Toaster } from "@/components/ui/toaster";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import { useMemberAccess } from "./hooks/useMemberAccess";
import Index from "./pages/Index";
import Dashboard from "./pages/Dashboard";
import Callback from "./pages/Callback";
import Auth from "./pages/Auth";
import Admin from "./pages/Admin";
import SocialListener from "./pages/SocialListener";
import EdgeFunctionStatus from "./pages/EdgeFunctionStatus";
import PublishedReport from "./pages/PublishedReport";
import NotFound from "./pages/NotFound";

const queryClient = new QueryClient();

// Standalone pages outside the tab system: only for full-access users.
function FullAccessOnly({ children }: { children: JSX.Element }) {
  // Read directly: useLinkedInAuth also fetches the profile and syncs the MCP token.
  const accessToken = (() => { try { return localStorage.getItem("linkedin_access_token"); } catch { return null; } })();
  const { access, failed, fullAccess } = useMemberAccess(accessToken);
  if (!accessToken || failed) return <Navigate to="/dashboard" replace />;
  if (!access) return null;
  return fullAccess && access.status === "active" ? children : <Navigate to="/dashboard" replace />;
}

const App = () => (
  <QueryClientProvider client={queryClient}>
    <TooltipProvider>
      <Toaster />
      <Sonner />
      <BrowserRouter>
        <Routes>
          <Route path="/" element={<Index />} />
          <Route path="/dashboard" element={<Dashboard />} />
          <Route path="/callback" element={<Callback />} />
          <Route path="/auth" element={<Auth />} />
          <Route path="/admin" element={<Admin />} />
          <Route path="/social-listener" element={<FullAccessOnly><SocialListener /></FullAccessOnly>} />
          <Route path="/edge-status" element={<EdgeFunctionStatus />} />
          <Route path="/report/:token" element={<PublishedReport />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </BrowserRouter>
    </TooltipProvider>
  </QueryClientProvider>
);

export default App;
