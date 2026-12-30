"use client";

import { createContext, useCallback, useContext } from "react";
import { DEMO_READ_ONLY_MESSAGE } from "@/lib/demo-accounts";
import { useToastStore } from "@/stores/toast";

const DemoContext = createContext(false);

export function DemoProvider({
  isDemo,
  children,
}: {
  isDemo: boolean;
  children: React.ReactNode;
}) {
  return <DemoContext value={isDemo}>{children}</DemoContext>;
}

/**
 * Returns a check for the start of any action a demo account may not take. It
 * shows the read-only message and returns true when the action must stop. The
 * server refuses these actions too; this only stops a dialog from opening first.
 */
export function useDemoGuard(): () => boolean {
  const isDemo = useContext(DemoContext);
  return useCallback(() => {
    if (isDemo) useToastStore.getState().show(DEMO_READ_ONLY_MESSAGE);
    return isDemo;
  }, [isDemo]);
}
