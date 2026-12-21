import React, { useEffect, useMemo, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  LuArrowLeft,
  LuChevronRight,
  LuFilm,
  LuFolderOpen,
  LuFolderPlus,
  LuGlobe,
  LuX,
} from "react-icons/lu";
import { useDialogFocusBoundary } from "../../lib/hooks/useDialogFocusBoundary";
import {
  externalServiceLabel,
  type ExternalItemAttachment,
  type ExternalListRouteContext,
} from "../../lib/library/externalListTypes";
import { safeExternalUrl } from "../../lib/library/externalTitleHelpers";
import { matchesLibraryQuery, splitLibrarySearchQuery } from "../../lib/library/search";
import type { LocalTitle } from "../../lib/localContent/model";
import { hasProviderCapability } from "../../lib/providers/providerSources";
import { settingsStorage } from "../../lib/storage";
import type { ProviderExtension } from "../../lib/storage/extensionStorage";
import useContentStore from "../../lib/zustand/contentStore";
import useLocalContentStore from "../../lib/zustand/localContentStore";
import { openExternalUrl } from "../../platform/externalLinks";
import { isTauriRuntime } from "../../platform/host";
import { FocusableButton } from "../layout/FocusableButton";
import { ExternalTitleLocalPicker } from "./ExternalTitleLocalPicker";
import { buildExternalSummary } from "./ExternalTitleMenuDialog";
import { ExternalTitleProviderSearch } from "./ExternalTitleProviderSearch";
import "./ExternalLibrary.css";

interface ExternalTitleAttachDialogProps {
  open: boolean;
  item?: ExternalListRouteContext;
  currentAttachment?: ExternalItemAttachment;
  onAttach: (attachment: Omit<ExternalItemAttachment, "attachedAt">) => void;
  onImportLocalFolder: (item: ExternalListRouteContext) => void;
  onManageProviders: () => void;
  onClose: () => void;
}

type ModalView = "sources" | "local-existing" | "search";

function ProviderBadge({ provider }: { provider: ProviderExtension }) {
  const [failed, setFailed] = useState(false);
  return (
    <span className="external-provider-icon">
      {provider.icon && !failed ? (
        <img src={provider.icon} alt="" onError={() => setFailed(true)} />
      ) : (
        provider.display_name.slice(0, 1).toUpperCase()
      )}
    </span>
  );
}

export const ExternalTitleAttachDialog: React.FC<ExternalTitleAttachDialogProps> = ({
  open,
  item,
  currentAttachment,
  onAttach,
  onImportLocalFolder,
  onManageProviders,
  onClose,
}) => {
  const installedProviders = useContentStore((state) => state.installedProviders);
  const activeProviderValue = useContentStore((state) => state.provider?.value);
  const localTitles = useLocalContentStore((state) => state.titles);
  const hideAdult = settingsStorage.hideAdultProviders();

  const [view, setView] = useState<ModalView>("sources");
  const [selectedProvider, setSelectedProvider] = useState<ProviderExtension>();

  const { ref, DialogFocusProvider } = useDialogFocusBoundary({
    isOpen: open && Boolean(item),
    focusKey: "EXTERNAL_ATTACH_DIALOG",
  });

  useEffect(() => {
    if (!open) return;
    setView("sources");
    setSelectedProvider(undefined);
  }, [open, item?.key]);

  const orderedProviders = useMemo(() => {
    const eligible = installedProviders.filter(
      (provider) =>
        !provider.disabled &&
        (!hideAdult || provider.adult !== true) &&
        hasProviderCapability(provider, "stream") &&
        hasProviderCapability(provider, "search"),
    );
    return [
      ...eligible.filter((provider) => provider.value === activeProviderValue),
      ...eligible.filter((provider) => provider.value !== activeProviderValue),
    ];
  }, [installedProviders, activeProviderValue, hideAdult]);

  const sortedLocalTitles = useMemo(() => {
    if (!item) return localTitles;
    const tokens = splitLibrarySearchQuery(item.title);
    const altTokens = item.altTitle ? splitLibrarySearchQuery(item.altTitle) : [];
    const matchesItem = (title: LocalTitle) => {
      const text = title.metadata?.title || title.name;
      return (
        (tokens.length > 0 && matchesLibraryQuery(text, tokens)) ||
        (altTokens.length > 0 && matchesLibraryQuery(text, altTokens))
      );
    };
    return [...localTitles].sort((a, b) => Number(matchesItem(b)) - Number(matchesItem(a)));
  }, [item, localTitles]);

  if (!item) return null;

  const externalUrl = safeExternalUrl(item.url);
  const linkedProviderName = currentAttachment
    ? currentAttachment.provider === "local"
      ? "Local content"
      : installedProviders.find((provider) => provider.value === currentAttachment.provider)
          ?.display_name || currentAttachment.provider
    : undefined;

  const headerTitle =
    view === "local-existing"
      ? "Local titles"
      : view === "search" && selectedProvider
        ? selectedProvider.display_name
        : currentAttachment
          ? "Change linked source"
          : "Link source";

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="extensions-dialog-overlay" />
        <DialogFocusProvider>
          <Dialog.Content
            ref={ref as any}
            className="extensions-dialog-content external-attach-dialog"
            onEscapeKeyDown={(event) => {
              if (view !== "sources") {
                event.preventDefault();
                setView("sources");
              }
            }}
          >
            <div className="extensions-dialog-header">
              <div className="library-dialog-title-row">
                {view !== "sources" && (
                  <FocusableButton
                    className="extensions-dialog-close"
                    aria-label="Back to sources"
                    onClick={() => setView("sources")}
                  >
                    <LuArrowLeft size={20} />
                  </FocusableButton>
                )}
                <Dialog.Title>{headerTitle}</Dialog.Title>
              </div>
              <div className="library-dialog-title-row">
                {view === "sources" && externalUrl && (
                  <FocusableButton
                    className="extensions-dialog-close"
                    aria-label={`Open on ${externalServiceLabel(item.service)}`}
                    onClick={() => void openExternalUrl(externalUrl).catch(() => {})}
                  >
                    <LuGlobe size={18} />
                  </FocusableButton>
                )}
                <FocusableButton
                  className="extensions-dialog-close"
                  aria-label="Close"
                  onClick={onClose}
                >
                  <LuX size={20} />
                </FocusableButton>
              </div>
            </div>
            <Dialog.Description className="sr-only">
              Choose a local folder or provider match for {item.title}
            </Dialog.Description>

            {view === "sources" ? (
              <>
                <div className="external-title-summary">
                  <span className="external-title-poster">
                    {item.poster ? <img src={item.poster} alt="" /> : <LuFilm size={22} />}
                  </span>
                  <div className="external-title-copy">
                    <h3>{item.title}</h3>
                    <p>{buildExternalSummary(item)}</p>
                    {linkedProviderName && (
                      <span className="external-status-pill linked">
                        Linked: {linkedProviderName}
                      </span>
                    )}
                  </div>
                </div>

                <div className="external-dialog-scroll">
                  {isTauriRuntime() && (
                    <>
                      <p className="external-section-label">Local</p>
                      <FocusableButton
                        className="external-action-row"
                        onClick={() => onImportLocalFolder(item)}
                      >
                        <span className="external-provider-icon">
                          <LuFolderPlus size={17} />
                        </span>
                        <span className="external-action-row-copy">
                          <span>Import local content</span>
                          <small>Pick a video folder on this device</small>
                        </span>
                        <LuChevronRight size={18} />
                      </FocusableButton>
                      {sortedLocalTitles.length > 0 && (
                        <FocusableButton
                          className="external-action-row"
                          onClick={() => setView("local-existing")}
                        >
                          <span className="external-provider-icon">
                            <LuFolderOpen size={17} />
                          </span>
                          <span className="external-action-row-copy">
                            <span>Choose existing local title</span>
                            <small>
                              {sortedLocalTitles.length} local{" "}
                              {sortedLocalTitles.length === 1 ? "title" : "titles"}
                            </small>
                          </span>
                          <LuChevronRight size={18} />
                        </FocusableButton>
                      )}
                    </>
                  )}

                  <p className="external-section-label">Providers</p>
                  {orderedProviders.length === 0 ? (
                    <div className="external-empty-box">
                      <span>No streaming providers installed.</span>
                      <FocusableButton
                        className="dialog-primary-button"
                        onClick={() => {
                          onClose();
                          onManageProviders();
                        }}
                      >
                        Manage providers
                      </FocusableButton>
                    </div>
                  ) : (
                    orderedProviders.map((provider) => {
                      const selected = currentAttachment?.provider === provider.value;
                      return (
                        <FocusableButton
                          key={provider.value}
                          className={`external-action-row${selected ? " selected" : ""}`}
                          onClick={() => {
                            setSelectedProvider(provider);
                            setView("search");
                          }}
                        >
                          <ProviderBadge provider={provider} />
                          <span className="external-action-row-copy">
                            <span>{provider.display_name}</span>
                            {selected && <small>Linked</small>}
                          </span>
                          <LuChevronRight size={18} />
                        </FocusableButton>
                      );
                    })
                  )}
                </div>
              </>
            ) : view === "local-existing" ? (
              <ExternalTitleLocalPicker
                item={item}
                titles={sortedLocalTitles}
                onSelect={onAttach}
              />
            ) : selectedProvider ? (
              <ExternalTitleProviderSearch
                item={item}
                provider={selectedProvider}
                onSelectPost={onAttach}
              />
            ) : null}
          </Dialog.Content>
        </DialogFocusProvider>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
