"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { signOutAction } from "@/app/(auth)/actions";
import { usePlayerStore } from "@/stores/player";
import {
  CompassIcon,
  DownloadIcon,
  FolderIcon,
  LogoutIcon,
  MusicIcon,
  SettingsIcon,
} from "@/components/icons";
import { NotificationDot } from "@/components/ui/NotificationDot";
import { fallBackToCachedDownloads } from "@/lib/offline/downloads-nav";

const NAV = [
  { href: "/discover", label: "Discover", Icon: CompassIcon },
  { href: "/playlists", label: "Playlists", Icon: FolderIcon },
  { href: "/library", label: "Library", Icon: MusicIcon },
  { href: "/downloads", label: "Downloads", Icon: DownloadIcon },
];

/** Bottom tab bar, shown below md. */
export function MobileNav({
  hasIncomingRequests = false,
}: {
  hasIncomingRequests?: boolean;
}) {
  const pathname = usePathname();
  return (
    <nav className="flex border-t border-border-subtle bg-surface-1 pb-[calc(env(safe-area-inset-bottom)+0.5rem)] md:hidden">
      {NAV.map(({ href, label, Icon }) => {
        const active = pathname.startsWith(href);
        return (
          <Link
            key={href}
            href={href}
            prefetch
            onClick={
              href === "/downloads" ? fallBackToCachedDownloads : undefined
            }
            aria-label={label}
            data-tour={`nav-${href.slice(1)}`}
            className={`relative flex flex-1 items-center justify-center py-3 ${
              active ? "text-accent-bright" : "text-fg-muted"
            }`}
          >
            <span
              className={`relative flex items-center justify-center transition-transform duration-100 ease-out ${
                active ? "-translate-y-0.5 scale-105" : ""
              }`}
            >
              <Icon size={26} />
              {href === "/discover" && hasIncomingRequests && (
                <NotificationDot overlay />
              )}
            </span>
            {active && (
              <span
                aria-hidden
                className="animate-pop-in absolute bottom-1 h-1 w-1 rounded-full bg-accent-bright"
              />
            )}
          </Link>
        );
      })}
    </nav>
  );
}

/** Compact top bar with logo and sign-out, shown below md. */
export function MobileTopBar() {
  return (
    <header className="flex items-center justify-between border-b border-border-subtle bg-surface-1 px-4 py-4 md:hidden">
      <Link
        href="/discover"
        className="font-display text-xl font-bold tracking-tight"
      >
        <span className="text-accent-bright">Web</span>Tunes
      </Link>
      <div className="flex items-center gap-4">
        <button
          onClick={() => usePlayerStore.getState().setSettingsOpen(true)}
          aria-label="Settings"
          className="flex items-center rounded-full p-2 text-fg-muted hover:bg-surface-2 hover:text-fg"
        >
          <SettingsIcon size={22} />
        </button>
        <form action={signOutAction}>
          <button
            type="submit"
            aria-label="Sign out"
            className="flex items-center rounded-full p-2 text-fg-muted hover:bg-surface-2 hover:text-fg"
          >
            <LogoutIcon size={22} />
          </button>
        </form>
      </div>
    </header>
  );
}
