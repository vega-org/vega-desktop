import React from "react";
import type { ExternalListTab } from "../../lib/library/externalListTypes";
import { FocusableButton } from "../layout/FocusableButton";
import { LibraryIcon } from "./LibraryIcon";

interface ExternalListTabsProps {
  tabs: readonly ExternalListTab[];
  activeTabId?: string;
  onSelectTab: (tabId: string) => void;
}

export const ExternalListTabs: React.FC<ExternalListTabsProps> = ({
  tabs,
  activeTabId,
  onSelectTab,
}) => {
  if (tabs.length === 0) return null;

  return (
    <nav className="library-chips" aria-label="External list tabs">
      {tabs.map((tab) => {
        const selected = tab.id === activeTabId;
        return (
          <FocusableButton
            key={tab.id}
            focusKey={`EXT_LIST_TAB_${tab.id}`}
            role="tab"
            aria-selected={selected}
            className={`library-chip${selected ? " selected" : ""}`}
            onClick={() => onSelectTab(tab.id)}
          >
            {tab.icon && <LibraryIcon icon={tab.icon} size={17} />}
            <span className="library-chip-name">{tab.name}</span>
            {tab.count !== undefined && (
              <span className="library-chip-count">{tab.count}</span>
            )}
          </FocusableButton>
        );
      })}
    </nav>
  );
};
