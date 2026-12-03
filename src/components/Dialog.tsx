"use client";

import { useEffect, useRef, useState } from "react";
import { XIcon } from "@/components/icons";
import { IconButton } from "@/components/ui/IconButton";
import { useBodyScrollLock } from "@/lib/use-body-scroll-lock";

export const DIALOG_EXIT_MS = 100; // matches the animate-*-out durations in globals.css

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export default function Dialog({
  title,
  open,
  onClose,
  children,
  wide = false,
  fullScreenOnMobile = false,
}: {
  title: string;
  open: boolean;
  onClose: () => void;
  children: React.ReactNode;
  wide?: boolean;
  /** Below md the panel fills the viewport, like the Now Playing sheet. */
  fullScreenOnMobile?: boolean;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  // A click only dismisses when the press also started on the backdrop: a
  // text-selection drag that ends outside the panel dispatches `click` here.
  const pressedBackdropRef = useRef(false);
  // Stay mounted briefly after close so the exit animation can play.
  const [closing, setClosing] = useState(false);
  const [prevOpen, setPrevOpen] = useState(open);
  // Snapshot of the last open-state children: parents often null their
  // content state on close, which would blank the panel mid-animation.
  // (Render-phase state adjustment per react.dev "storing information
  // from previous renders".)
  const [lastChildren, setLastChildren] = useState<React.ReactNode>(null);
  if (open && children !== lastChildren) setLastChildren(children);
  // What had focus when the dialog opened. Captured here, not in the effect:
  // an autoFocus field inside the panel takes focus at commit, before effects.
  const [trigger, setTrigger] = useState<Element | null>(null);
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) setTrigger(document.activeElement);
    else setClosing(true);
  }

  useEffect(() => {
    if (!closing) return;
    const t = setTimeout(() => setClosing(false), DIALOG_EXIT_MS);
    return () => clearTimeout(t);
  }, [closing]);

  useBodyScrollLock(open);

  // Modal focus contract: move focus into the panel on open, restore it to the
  // trigger on close, and keep Tab cycling inside (it otherwise walks straight
  // out into the page behind the backdrop).
  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    const previouslyFocused = trigger ?? document.activeElement;
    if (!panel?.contains(document.activeElement)) panel?.focus();
    return () => {
      if (previouslyFocused instanceof HTMLElement) previouslyFocused.focus();
    };
  }, [open, trigger]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel) return;
      // offsetParent filters out display:none controls (hidden file inputs).
      const focusables = Array.from(
        panel.querySelectorAll<HTMLElement>(FOCUSABLE)
      ).filter((el) => el.offsetParent !== null);
      if (focusables.length === 0) {
        e.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || active === panel)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open && !closing) return null;

  // Tailwind only sees complete class names, so each variant is spelled out.
  const panelSize = fullScreenOnMobile
    ? `flex h-dvh max-h-none max-w-none flex-col rounded-none border-0 px-4 pb-[calc(env(safe-area-inset-bottom)+1rem)] pt-[calc(env(safe-area-inset-top)+1rem)] md:block md:h-auto md:max-h-[85vh] md:rounded-xl md:border md:border-border md:p-6 ${wide ? "md:max-w-2xl" : "md:max-w-sm"}`
    : `max-h-[85vh] ${wide ? "max-w-2xl" : "max-w-sm"} rounded-xl border border-border p-6`;

  // z-[75]: above the mobile sheets (z-50/60) and the kebab menus (z-[70]) that
  // open dialogs (Edit details, delete confirms), below Toast (z-[80]).
  return (
    <div
      className={`${open ? "animate-fade-in" : "animate-fade-out"} fixed inset-0 z-[75] flex items-center justify-center bg-black/70 ${fullScreenOnMobile ? "p-0 md:p-4" : "p-4"}`}
      onMouseDown={(e) => {
        pressedBackdropRef.current = e.target === e.currentTarget;
      }}
      onClick={
        open
          ? (e) => {
              if (pressedBackdropRef.current && e.target === e.currentTarget) {
                onClose();
              }
            }
          : undefined
      }
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className={`${open ? "animate-pop-in" : "animate-pop-out"} w-full ${panelSize} overflow-y-auto bg-surface-1 shadow-2xl outline-none`}
      >
        <div className="mb-4 flex shrink-0 items-center justify-between">
          <h2 className="font-display text-lg font-semibold">{title}</h2>
          <IconButton onClick={onClose} aria-label="Close" className="text-fg-muted">
            <XIcon size={18} />
          </IconButton>
        </div>
        {open ? children : lastChildren}
      </div>
    </div>
  );
}
