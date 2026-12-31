import { createContext, useContext } from "react";
import { useNavigate } from "react-router-dom";

export const NavigationContext = createContext(null);

/**
 * Returns a coordinated back-to-menu navigator that prepares the Menu video
 * to Frame 0 before swapping routes (with zero exit impact cut), falling back
 * cleanly to React Router navigation if used outside AppRoutes.
 */
export function useGoHome() {
  const ctx = useContext(NavigationContext);
  const navigate = useNavigate();
  if (ctx?.goHome) return ctx.goHome;
  return () => navigate("/");
}
