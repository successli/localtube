import { cn } from "@/lib/utils";
import { useLeftSidebar } from "./left-sidebar-context";
import { Button } from "./ui/button";
import { PanelLeft } from "lucide-react";
import { isWebMode } from "@/lib/web-electron-polyfill";
import { useIsMobile } from "@/hooks/use-mobile";

export default function Nav({
  children,
  className
}: {
  children: React.ReactNode;
  className?: string;
}) {
  const { state: leftState, toggleSidebar: toggleLeftSidebar } = useLeftSidebar();
  const webMode = isWebMode();
  const isMobile = useIsMobile();

  return (
    <nav
      data-tauri-drag-region
      className={cn(
        "border-b pl-2 pr-2 h-11 shrink-0 flex items-center sticky top-0 z-10 w-full border-sidebar-border! text-foreground bg-background gap-1",
        className ? className : ""
      )}
    >
      <div className="flex items-center">
        {!webMode && (
          <div
            className={cn(
              "transition-[width] duration-150 ease-in-out shrink-0 overflow-hidden",
              leftState === "collapsed" ? "w-20" : "w-0"
            )}
          />
        )}
        <Button
          data-sidebar="trigger"
          variant="ghost"
          size={isMobile ? "sm" : "icon"}
          className={cn(
            "[app-region:no-drag] [-webkit-app-region:no-drag] shrink-0",
            isMobile ? "h-8 px-2 gap-1.5" : "h-7 w-7"
          )}
          onClick={toggleLeftSidebar}
        >
          <PanelLeft size={18} strokeWidth={2} />
          {isMobile ? <span className="text-xs font-medium">目录</span> : <span className="sr-only">Toggle Left Sidebar</span>}
        </Button>
      </div>
      <div className="flex flex-1 items-center justify-between min-w-0">
        {children}
      </div>
    </nav>
  );
}
