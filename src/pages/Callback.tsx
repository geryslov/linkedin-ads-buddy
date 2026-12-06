import pipelightLogo from "@/assets/pipelight-logo.png";
import { useEffect } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useLinkedInAuth } from "@/hooks/useLinkedInAuth";
import { Loader2 } from "lucide-react";

export default function Callback() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { exchangeToken } = useLinkedInAuth();

  useEffect(() => {
    const code = searchParams.get("code");
    const state = searchParams.get("state");
    const storedState = localStorage.getItem("linkedin_oauth_state");

    if (code && state === storedState) {
      exchangeToken(code).then((token) => {
        // If opened as a popup (by iframe preview), post message back to opener
        if (window.opener) {
          window.opener.postMessage(
            { type: 'linkedin-oauth-complete', token: token || null },
            window.location.origin
          );
          // Don't navigate — the popup will be closed by the opener
        } else {
          if (token) {
            navigate("/dashboard");
          } else {
            navigate("/");
          }
        }
      });
    } else {
      if (window.opener) {
        window.opener.postMessage(
          { type: 'linkedin-oauth-complete', token: null },
          window.location.origin
        );
      } else {
        navigate("/");
      }
    }
  }, [searchParams, exchangeToken, navigate]);

  return (
    <div className="min-h-screen flex items-center justify-center">
      <div className="text-center space-y-6">
        <div className="relative inline-flex">
          <img src={pipelightLogo} alt="Pipelight" className="h-16 w-16" />
          <div className="absolute -bottom-1 -right-1 p-1.5 rounded-full bg-card border border-border">
            <Loader2 className="h-4 w-4 animate-spin text-foreground" />
          </div>
        </div>
        <div>
          <h2 className="text-xl font-semibold mb-2">Connecting to LinkedIn</h2>
          <p className="text-muted-foreground">Finishing sign-in</p>
        </div>
      </div>
    </div>
  );
}
