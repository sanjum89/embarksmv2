import { createContext, useCallback, useContext, useEffect, type ReactNode } from "react";

// Site access works like Acme Embark: a single shared password checked on the server (/login), an HttpOnly
// signed session cookie, and middleware that serves nothing — not this bundle, not /api — without it. So
// if this code is running, the visitor holds a valid site session. The site identity sees every account.
//
// This context keeps the shape the app already uses (authUser, isSuperAdmin, allowedAccountIds, signOut).

export interface SiteUser {
  id: string;
  email: string | null;
  app_metadata: { role: "superadmin" };
}

const SITE_USER: SiteUser = { id: "site", email: null, app_metadata: { role: "superadmin" } };

interface AuthContextType {
  authUser: SiteUser | null;
  authLoading: boolean;
  authError: string | null;
  isSuperAdmin: boolean;
  allowedAccountIds: string[] | null; // null = all accounts visible
  retry: () => void;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  authUser: SITE_USER,
  authLoading: false,
  authError: null,
  isSuperAdmin: true,
  allowedAccountIds: null,
  retry: () => {},
  signOut: async () => {},
});

const SITE_CHECK_MS = 5 * 60 * 1000;

export function AuthProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    // Site session expiry or logout in another tab: send this tab to the login page.
    const check = async () => {
      try {
        const res = await fetch("/api/session", { credentials: "same-origin", cache: "no-store" });
        if (res.status === 401) window.location.assign("/login");
      } catch {
        /* offline: try again later */
      }
    };
    const onVisible = () => document.visibilityState === "visible" && check();
    const timer = window.setInterval(check, SITE_CHECK_MS);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  const signOut = useCallback(async () => {
    try {
      Object.keys(localStorage)
        .filter((k) => k.startsWith("signedInUsers_") || k.startsWith("lastActiveUser_") || k === "activeAccountId")
        .forEach((k) => localStorage.removeItem(k));
    } catch {}
    // Clears the HttpOnly site cookie server-side and shows the login page.
    window.location.assign("/logout");
  }, []);

  return (
    <AuthContext.Provider
      value={{ authUser: SITE_USER, authLoading: false, authError: null, isSuperAdmin: true, allowedAccountIds: null, retry: () => window.location.reload(), signOut }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
