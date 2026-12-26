import React from "react";
import {isTauriRuntime} from "../../platform/host";
import { LuMenu as Menu } from "react-icons/lu";
import { useLocation } from "react-router-dom";
import { FocusableNavLink } from "./FocusableNavLink";
import { AnimatedNavIcon, type AnimatedNavIconName } from "./AnimatedNavIcon";
import { FocusableButton } from "./FocusableButton";
import { isWindowsPlatform } from "./WindowControls";
import {
  useFocusable,
  FocusContext,
} from "@noriginmedia/norigin-spatial-navigation-react";
import { settingsStorage } from "../../lib/storage";
import type { SidebarStyle } from "../../lib/storage/SettingsStorage";
import { accountBackendEnabled } from "../../lib/account/config";
import { getAccountSession, getActiveAccountKey } from "../../lib/account/secureStore";
import { useAccountSyncStore } from "../../lib/account/syncStateStore";
import type { ProfileIconDisplay } from "../../lib/account/types";
import { ProfileAvatar } from "../account/ProfileAvatar";
import "./Sidebar.css";

type NavigationDestinationConfig = {
  to: string;
  label: string;
  icon: AnimatedNavIconName;
  focusKey?: string;
};

type NavigationRoot = "/" | "/feed" | "/search" | "/watchlist" | "/downloads" | "/extensions" | "/settings";

const getNavigationRoot = (pathname: string): NavigationRoot => {
  if (pathname.startsWith("/feed")) return "/feed";
  if (pathname.startsWith("/search")) return "/search";
  if (pathname.startsWith("/watchlist")) return "/watchlist";
  if (pathname.startsWith("/downloads")) return "/downloads";
  if (pathname.startsWith("/extensions")) return "/extensions";
  if (pathname.startsWith("/settings")) return "/settings";
  return "/";
};

const primaryDestinations: NavigationDestinationConfig[] = [
  { to: "/", label: "Home", icon: "home", focusKey: "SIDEBAR_HOME" },
  { to: "/feed", label: "Feed", icon: "feed", focusKey: "SIDEBAR_FEED" },
  { to: "/search", label: "Search", icon: "search" },
  { to: "/watchlist", label: "Library", icon: "watchlist" },
  { to: "/downloads", label: "Downloads", icon: "download" },
];

const utilityDestinations: NavigationDestinationConfig[] = [
  { to: "/extensions", label: "Extensions", icon: "extensions" },
  { to: "/settings", label: "Settings", icon: "settings" },
];

const NavigationDestination = ({
  to,
  label,
  icon,
  focusKey,
  navigationTarget = to,
  navigationState,
  active = false,
  profileIcon,
}: NavigationDestinationConfig & {
  navigationTarget?: string;
  navigationState?: unknown;
  active?: boolean;
  profileIcon?: ProfileIconDisplay | null;
}) => (
  <FocusableNavLink
    focusKey={focusKey}
    to={navigationTarget}
    state={navigationState}
    active={active}
    className={({ isActive }) => `nav-item ${isActive ? "active" : ""}`}
    title={label}
  >
    {({ isActive }) => (
      <>
        <span className="nav-indicator" aria-hidden="true" />
        <span className="nav-icon" aria-hidden="true">
          {icon === "settings" && profileIcon ? (
            <span
              style={{
                display: "inline-flex",
                padding: 1,
                borderRadius: "9999px",
                boxShadow: isActive ? "0 0 0 2px var(--primary, #fff)" : "0 0 0 1px rgba(255,255,255,0.22)",
              }}
            >
              <ProfileAvatar icon={profileIcon} size={22} alt="Account" />
            </span>
          ) : (
            <AnimatedNavIcon name={icon} active={isActive} size={24} />
          )}
        </span>
        <span className="nav-label">{label}</span>
      </>
    )}
  </FocusableNavLink>
);

const useSettingsProfileIcon = (): ProfileIconDisplay | null => {
  const cachedProfile = useAccountSyncStore((s) => s.cachedProfile);
  const [enabled, setEnabled] = React.useState(() =>
    settingsStorage.isShowProfileInSettingsIconEnabled(),
  );
  const [, setAccountTick] = React.useState(0);

  React.useEffect(() => {
    const onToggle = () => setEnabled(settingsStorage.isShowProfileInSettingsIconEnabled());
    const onAccount = () => setAccountTick((n) => n + 1);
    window.addEventListener("vega_settings_icon_profile_changed", onToggle);
    window.addEventListener("vega-account-changed", onAccount);
    return () => {
      window.removeEventListener("vega_settings_icon_profile_changed", onToggle);
      window.removeEventListener("vega-account-changed", onAccount);
    };
  }, []);

  if (!accountBackendEnabled || !enabled) return null;
  const session = getAccountSession(getActiveAccountKey());
  if (!session || !cachedProfile) return null;
  return cachedProfile.icon;
};

/** Current sidebar style; updates when it is changed in Settings. */
export const useSidebarStyle = (): SidebarStyle => {
  const [style, setStyle] = React.useState<SidebarStyle>(() => settingsStorage.getSidebarStyle());
  React.useEffect(() => {
    const update = () => setStyle(settingsStorage.getSidebarStyle());
    window.addEventListener("vega_sidebar_style_changed", update);
    return () => window.removeEventListener("vega_sidebar_style_changed", update);
  }, []);
  return style;
};

export const Sidebar: React.FC = () => {
  const location = useLocation();
  const glass = useSidebarStyle() === "glass";
  const settingsProfileIcon = useSettingsProfileIcon();
  const tvMode = settingsStorage.isTvModeEnabled();
  const [collapsed, setCollapsed] = React.useState(() =>
    localStorage.getItem("vegaSidebarCollapsed") !== "false",
  );
  const { ref, focusKey } = useFocusable({
    focusable: tvMode,
    trackChildren: true,
    preferredChildFocusKey: "SIDEBAR_HOME",
  });
  const currentRoot = getNavigationRoot(location.pathname);
  const currentRoute = `${location.pathname}${location.search}${location.hash}`;
  const [lastRoutes, setLastRoutes] = React.useState<Partial<Record<NavigationRoot, string>>>({});

  React.useEffect(() => {
    setLastRoutes((routes) => {
      if (routes[currentRoot] === currentRoute) return routes;
      return { ...routes, [currentRoot]: currentRoute };
    });
  }, [currentRoot, currentRoute]);

  const getNavigationTarget = (root: string) => {
    const destinationRoot = root as NavigationRoot;
    return destinationRoot === currentRoot
      ? destinationRoot
      : lastRoutes[destinationRoot] || destinationRoot;
  };

  const getNavigationState = (root: string) => {
    const destinationRoot = root as NavigationRoot;
    const target = getNavigationTarget(destinationRoot);
    if (destinationRoot !== currentRoot && target !== destinationRoot) {
      return { sidebarRestoreRoot: destinationRoot };
    }
    return undefined;
  };

  const toggleSidebar = () => {
    setCollapsed((current) => {
      const next = !current;
      localStorage.setItem("vegaSidebarCollapsed", String(next));
      return next;
    });
  };

  const visiblePrimary = primaryDestinations.filter(
    (destination) => destination.to !== "/downloads" || isTauriRuntime(),
  );
  const renderDestinations = (destinations: NavigationDestinationConfig[]) =>
    destinations.map((destination) => (
      <NavigationDestination
        key={destination.to}
        {...destination}
        navigationTarget={getNavigationTarget(destination.to)}
        navigationState={getNavigationState(destination.to)}
        active={destination.to === currentRoot}
        profileIcon={destination.icon === "settings" ? settingsProfileIcon : undefined}
      />
    ));

  if (glass) {
    // Floating glass pill, vertically centered and only as tall as its tabs.
    return (
      <FocusContext.Provider value={focusKey}>
        <aside className="sidebar sidebar-glass" ref={ref as any}>
          <nav className="sidebar-nav" aria-label="Main navigation">
            <div className="nav-group">{renderDestinations(visiblePrimary)}</div>
            <div className="nav-group nav-group-utility">
              {renderDestinations(utilityDestinations)}
            </div>
          </nav>
        </aside>
      </FocusContext.Provider>
    );
  }

  return (
    <FocusContext.Provider value={focusKey}>
      <aside className={`sidebar ${collapsed ? "collapsed" : ""}`} ref={ref as any}>
        <div
          className="sidebar-brand"
          {...(isWindowsPlatform() ? { "data-tauri-drag-region": true } : {})}
        >
          <FocusableButton
            className="sidebar-menu-toggle"
            onClick={toggleSidebar}
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-expanded={!collapsed}
          >
            <Menu size={20} />
          </FocusableButton>
          <div className="sidebar-logo" aria-label="Vega" data-tauri-drag-region>
            <span className="sidebar-brand-icon" aria-hidden="true" data-tauri-drag-region />
            <span className="sidebar-brand-name" data-tauri-drag-region>Vega</span>
          </div>
        </div>

        <nav className="sidebar-nav" aria-label="Main navigation">
          <div className="nav-group">{renderDestinations(visiblePrimary)}</div>

          <div className="nav-group nav-group-utility">
            {renderDestinations(utilityDestinations)}
          </div>
        </nav>
      </aside>
    </FocusContext.Provider>
  );
};
