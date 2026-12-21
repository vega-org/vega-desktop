import React, { useEffect, useMemo, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  LuArrowLeft,
  LuBookmark,
  LuChevronRight,
  LuListPlus,
  LuPuzzle,
  LuX,
} from "react-icons/lu";
import { feedServiceLabel, type FeedCatalogDraft } from "../../lib/feed/feedTypes";
import { useDialogFocusBoundary } from "../../lib/hooks/useDialogFocusBoundary";
import { fetchConnectedList } from "../../lib/library/externalListApi";
import type {
  ExternalListService,
  ExternalListTab,
} from "../../lib/library/externalListTypes";
import {
  getTrackerConnection,
  subscribeTrackerAccounts,
  supportsTrackerAccounts,
} from "../../lib/tracking/trackerAccounts";
import { FocusableButton } from "../layout/FocusableButton";
import { TrackerLogo } from "../tracking/TrackerLogo";
import { AddCatalogLibraryView } from "./AddCatalogLibraryView";
import { AddCatalogProviderView } from "./AddCatalogProviderView";
import {
  SERVICE_TABS,
  buildPersonalRows,
  getPresetsForService,
  personalTabDraft,
  type AddCatalogDbService,
  type AddCatalogTabId,
} from "./addCatalogHelpers";

interface AddCatalogDialogProps {
  open: boolean;
  onSelectDraft: (draft: FeedCatalogDraft) => void;
  onSelectPublicImport: (service: AddCatalogDbService) => void;
  onOpenSocialTracking: () => void;
  onOpenExtensions: () => void;
  onClose: () => void;
}

export const AddCatalogDialog: React.FC<AddCatalogDialogProps> = ({
  open,
  onSelectDraft,
  onSelectPublicImport,
  onOpenSocialTracking,
  onOpenExtensions,
  onClose,
}) => {
  const { ref, DialogFocusProvider } = useDialogFocusBoundary({
    isOpen: open,
    focusKey: "FEED_ADD_CATALOG_DIALOG",
  });

  const [service, setService] = useState<AddCatalogTabId>("tmdb");
  const [view, setView] = useState<"browse" | "library">("browse");
  const [trackingRev, setTrackingRev] = useState(0);
  const [connectedName, setConnectedName] = useState<string>();
  const [remoteTabs, setRemoteTabs] = useState<
    Partial<Record<ExternalListService, ExternalListTab[]>>
  >({});
  const canUseAccounts = supportsTrackerAccounts();

  useEffect(() => subscribeTrackerAccounts(() => setTrackingRev((r) => r + 1)), []);

  useEffect(() => {
    if (open) setView("browse");
  }, [open]);

  useEffect(() => {
    if (!open || service === "tmdb" || service === "provider" || !supportsTrackerAccounts()) {
      setConnectedName(undefined);
      return;
    }
    let cancelled = false;
    const extService = service;
    getTrackerConnection(extService)
      .then((conn) => {
        if (cancelled) return;
        setConnectedName(conn?.name);
        if (!conn) return;
        return fetchConnectedList(extService).then((data) => {
          if (!cancelled) {
            setRemoteTabs((prev) => ({ ...prev, [extService]: data.tabs }));
          }
        });
      })
      .catch(() => {
        if (!cancelled) setConnectedName(undefined);
      });
    return () => {
      cancelled = true;
    };
  }, [open, service, trackingRev]);

  const presets = useMemo(() => getPresetsForService(service), [service]);
  const personalRows = useMemo(
    () => buildPersonalRows(service, remoteTabs),
    [service, remoteTabs],
  );

  const chooseDraft = (draft: FeedCatalogDraft) => {
    onClose();
    onSelectDraft(draft);
  };

  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="extensions-dialog-overlay" />
        <DialogFocusProvider>
          <Dialog.Content
            ref={ref as any}
            className="extensions-dialog-content feed-dialog"
          >
            <div className="extensions-dialog-header">
              <div className="feed-inline-input-row">
                {view === "library" && (
                  <FocusableButton
                    className="feed-icon-btn"
                    aria-label="Back to catalogs"
                    onClick={() => setView("browse")}
                  >
                    <LuArrowLeft size={18} />
                  </FocusableButton>
                )}
                <Dialog.Title>{view === "library" ? "From Library" : "Add catalog"}</Dialog.Title>
              </div>
              <FocusableButton
                className="extensions-dialog-close"
                aria-label="Close add catalog"
                onClick={onClose}
              >
                <LuX size={20} />
              </FocusableButton>
            </div>

            {view === "browse" && (
              <div className="feed-service-tabs" role="tablist" aria-label="Catalog services">
                {SERVICE_TABS.map((tab) => (
                  <FocusableButton
                    key={tab.id}
                    role="tab"
                    aria-selected={service === tab.id}
                    className={`feed-service-tab ${service === tab.id ? "active" : ""}`}
                    onClick={() => setService(tab.id)}
                  >
                    {tab.id === "provider" ? (
                      <LuPuzzle size={19} aria-hidden="true" />
                    ) : (
                      <TrackerLogo id={tab.id} size={19} />
                    )}
                    <span>{tab.id === "myanimelist" ? "MAL" : tab.label}</span>
                  </FocusableButton>
                ))}
              </div>
            )}

            <div className="feed-dialog-scroll">
              {view === "library" ? (
                <AddCatalogLibraryView onSelectDraft={chooseDraft} />
              ) : service === "provider" ? (
                <AddCatalogProviderView
                  onSelectDraft={chooseDraft}
                  onOpenExtensions={() => {
                    onClose();
                    onOpenExtensions();
                  }}
                />
              ) : (
                <>
                  <div className="feed-option-group">
                    <p className="feed-option-label">Discover</p>
                    {presets.map((preset) => (
                      <FocusableButton
                        key={preset.key}
                        className="feed-option-row"
                        onClick={() => chooseDraft(preset.draft)}
                      >
                        <div className="feed-option-copy">
                          <div className="feed-option-title"><span>{preset.title}</span></div>
                          <span className="feed-option-subtitle">{preset.subtitle}</span>
                        </div>
                        <LuChevronRight size={18} aria-hidden="true" />
                      </FocusableButton>
                    ))}
                  </div>

                  {canUseAccounts && service !== "tmdb" && (
                    <div className="feed-option-group">
                      <p className="feed-option-label">My Lists</p>
                      {connectedName && service === "anilist" && (
                        <FocusableButton
                          className="feed-option-row"
                          onClick={() =>
                            chooseDraft({
                              name: "My Sequels",
                              service: "anilist",
                              source: { kind: "anilist-sequels" },
                            })
                          }
                        >
                          <div className="feed-option-copy">
                            <div className="feed-option-title"><span>My Sequels</span></div>
                            <span className="feed-option-subtitle">
                              Follow-ups to anime you&apos;ve started or finished
                            </span>
                          </div>
                          <LuChevronRight size={18} aria-hidden="true" />
                        </FocusableButton>
                      )}
                      {connectedName ? (
                        personalRows.map((tab) => (
                          <FocusableButton
                            key={`my-${tab.id}`}
                            className="feed-option-row"
                            onClick={() => chooseDraft(personalTabDraft(service, tab))}
                          >
                            <div className="feed-option-copy">
                              <div className="feed-option-title"><span>{tab.name}</span></div>
                              <span className="feed-option-subtitle">
                                {tab.count !== undefined
                                  ? `${tab.count} titles · @${connectedName}`
                                  : `@${connectedName}`}
                              </span>
                            </div>
                            <LuChevronRight size={18} aria-hidden="true" />
                          </FocusableButton>
                        ))
                      ) : (
                        <FocusableButton
                          className="feed-option-row"
                          onClick={() => {
                            onClose();
                            onOpenSocialTracking();
                          }}
                        >
                          <TrackerLogo id={service} size={18} />
                          <div className="feed-option-copy">
                            <div className="feed-option-title">
                              <span>Connect {feedServiceLabel(service)}</span>
                            </div>
                            <span className="feed-option-subtitle">
                              Sign in under Social &amp; Tracking to add personal lists
                            </span>
                          </div>
                          <LuChevronRight size={18} aria-hidden="true" />
                        </FocusableButton>
                      )}
                    </div>
                  )}

                  <div className="feed-option-group">
                    <p className="feed-option-label">Other</p>
                    <FocusableButton
                      className="feed-option-row"
                      onClick={() => {
                        onClose();
                        onSelectPublicImport(service);
                      }}
                    >
                      <LuListPlus size={18} aria-hidden="true" />
                      <div className="feed-option-copy">
                        <div className="feed-option-title"><span>Import public list</span></div>
                        <span className="feed-option-subtitle">
                          {service === "tmdb"
                            ? "Add a public TMDB list URL or ID"
                            : `Add a public ${feedServiceLabel(service)} list or user profile`}
                        </span>
                      </div>
                      <LuChevronRight size={18} aria-hidden="true" />
                    </FocusableButton>

                    <FocusableButton
                      className="feed-option-row"
                      onClick={() => setView("library")}
                    >
                      <LuBookmark size={18} aria-hidden="true" />
                      <div className="feed-option-copy">
                        <div className="feed-option-title"><span>From Library</span></div>
                        <span className="feed-option-subtitle">
                          Use a Library category or imported list
                        </span>
                      </div>
                      <LuChevronRight size={18} aria-hidden="true" />
                    </FocusableButton>
                  </div>
                </>
              )}
            </div>
          </Dialog.Content>
        </DialogFocusProvider>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
