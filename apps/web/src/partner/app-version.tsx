import { useEffect } from "react";
import { useUpdated } from "@/hooks/use-updated";
import { joinedHang } from "@/lib/hang-store";
import { reloadPage } from "@/lib/page";

// A tab left open runs the Ember it loaded. Ember already notices an update (hooks/use-updated.ts) and says so
// in a notice that asks for a click; a tab nobody is looking at, or a notice that was closed, leaves the person
// on the old version. This reloads the page itself once Ember has been updated, but only when nothing would be
// lost: no text typed and not sent, no call, no dialog open. Where it can't, the notice stays as it was.

/** How soon after reloading itself a page may do so again, so a version that never matches can't loop. */
export const RELOAD_AGAIN_AFTER_MS = 5 * 60_000;
/** How often a page that is waiting for a safe moment looks again. */
export const LOOK_AGAIN_MS = 15_000;
const REMEMBER = "app-version.reloaded-at";

/** Whether any editor or field on the page holds text, or an attachment, that reloading would lose. */
export function holdsUnsent(root: ParentNode = document): boolean {
  for (const editor of root.querySelectorAll("lexxy-editor")) {
    const value = (editor as unknown as { value?: string }).value ?? "";
    if (value.replace(/<[^>]*>/g, "").trim() !== "" || /<action-text-attachment/i.test(value)) return true;
  }
  const fields = root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('textarea, input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"])');
  return [...fields].some((field) => field.value.trim() !== "");
}

const reloadedAt = () => {
  try {
    return Number(sessionStorage.getItem(REMEMBER)) || 0;
  } catch {
    return 0;
  }
};

const remember = (now: number) => {
  try {
    sessionStorage.setItem(REMEMBER, String(now));
  } catch {
    // Without storage the page can only be left to the notice's button.
  }
};

/** Whether the page can be reloaded now without losing anything, or reloading again too soon. */
export function safeToReload(now = Date.now()): boolean {
  if (now - reloadedAt() < RELOAD_AGAIN_AFTER_MS) return false;
  if (joinedHang() !== null) return false;
  if (document.querySelector("dialog[open], [role='dialog']")) return false;
  return !holdsUnsent();
}

/** Reloads the page once Ember has been updated and it is safe to, looking again until it is. Draws nothing. */
export function AutoReloadOnUpdate() {
  const updated = useUpdated();
  useEffect(() => {
    if (!updated) return;
    const attempt = () => {
      if (!safeToReload()) return;
      remember(Date.now());
      reloadPage();
    };
    attempt();
    const timer = setInterval(attempt, LOOK_AGAIN_MS);
    document.addEventListener("visibilitychange", attempt);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", attempt);
    };
  }, [updated]);
  return null;
}
