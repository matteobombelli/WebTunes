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

export default function Sidebar({
  userName,
  userEmail,
  hasIncomingRequests = false,
}: {
  userName: string | null;
  userEmail: string;
  hasIncomingRequests?: boolean;
}) {
  const pathname = usePathname();

  return (
    <aside className="hidden w-56 shrink-0 flex-col border-r border-border-subtle bg-surface-1 md:flex">
      <Link
        href="/discover"
        className="px-5 py-5 font-display text-xl font-bold tracking-tight"
      >
        <span className="text-accent-bright">Web</span>Tunes
      </Link>
      <nav className="flex flex-col gap-1 px-3">
        {NAV.map((item) => {
          const active = pathname.startsWith(item.href);
          return (
            <Link
              key={item.href}
              href={item.href}
              prefetch
              onClick={
                item.href === "/downloads"
                  ? fallBackToCachedDownloads
                  : undefined
              }
              data-tour={`nav-${item.href.slice(1)}`}
              className={`flex items-center gap-2 rounded-md px-3 py-2 text-sm font-medium transition-colors ${
                active
                  ? "bg-accent/10 text-accent-bright"
                  : "text-fg-muted hover:bg-surface-2/60 hover:text-fg"
              }`}
            >
              <item.Icon size={16} />
              {item.label}
              {item.href === "/discover" && hasIncomingRequests && (
                <NotificationDot className="ml-auto" />
              )}
            </Link>
          );
        })}
      </nav>
      <div className="mt-auto border-t border-border-subtle p-4">
        <p className="truncate text-sm font-medium text-fg">
          {userName ?? "Account"}
        </p>
        <p className="truncate text-xs text-fg-subtle">{userEmail}</p>
        <div className="mt-2 flex items-center gap-4">
          <button
            onClick={() => usePlayerStore.getState().setSettingsOpen(true)}
            className="flex items-center gap-1.5 text-xs text-fg-muted hover:text-fg"
          >
            <SettingsIcon size={14} />
            Settings
          </button>
          <form action={signOutAction} className="flex">
            <button
              type="submit"
              className="flex items-center gap-1.5 text-xs text-fg-muted hover:text-fg"
            >
              <LogoutIcon size={14} />
              Sign out
            </button>
          </form>
        </div>
      </div>
    </aside>
  );
}
