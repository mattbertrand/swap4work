import { useEffect, useRef } from "react";
import { useLocation } from "react-router-dom";
import { useSidebar } from "@/components/ui/sidebar";

/**
 * Closes the mobile navigation drawer whenever the route changes.
 *
 * The drawer is a modal Sheet, so without this it stays on top of the page the
 * user just navigated to. Every navigation produces a new location key (even a
 * tap on the route already open), so this covers sidebar links, the Sign In
 * button, the primary action button and any programmatic redirect.
 *
 * Desktop is untouched: the persistent sidebar uses its own state, never
 * `openMobile`.
 */
export default function MobileSidebarAutoClose() {
  const { isMobile, setOpenMobile } = useSidebar();
  const { key } = useLocation();
  const lastKey = useRef(key);

  useEffect(() => {
    if (lastKey.current === key) return;
    lastKey.current = key;
    if (isMobile) setOpenMobile(false);
  }, [key, isMobile, setOpenMobile]);

  return null;
}