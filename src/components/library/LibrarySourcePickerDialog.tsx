import React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  LuBookmark,
  LuCheck,
  LuListPlus,
  LuTrash2,
  LuUserPlus,
  LuX,
} from "react-icons/lu";
import { useDialogFocusBoundary } from "../../lib/hooks/useDialogFocusBoundary";
import type {
  ImportedListConfig,
  LibrarySourceSelection,
} from "../../lib/library/externalListTypes";
import type { Connections } from "../../lib/tracking/manualTracking";
import { TRACKER_SERVICES, type TrackerId } from "../../lib/tracking/trackerAuth";
import { FocusableButton } from "../layout/FocusableButton";
import { TrackerLogo } from "../tracking/TrackerLogo";
import "./ExternalLibrary.css";

interface LibrarySourcePickerDialogProps {
  open: boolean;
  activeSource: LibrarySourceSelection;
  localCount: number;
  connections: Connections;
  showAccountOptions: boolean;
  importedLists: readonly ImportedListConfig[];
  onSelect: (source: LibrarySourceSelection) => void;
  onOpenImport: () => void;
  onOpenConnectAccounts: () => void;
  onRemoveImported: (list: ImportedListConfig) => void;
  onClose: () => void;
}

export const LibrarySourcePickerDialog: React.FC<LibrarySourcePickerDialogProps> = ({
  open,
  activeSource,
  localCount,
  connections,
  showAccountOptions,
  importedLists,
  onSelect,
  onOpenImport,
  onOpenConnectAccounts,
  onRemoveImported,
  onClose,
}) => {
  const { ref, DialogFocusProvider } = useDialogFocusBoundary({
    isOpen: open,
    focusKey: "LIBRARY_SOURCE_PICKER_DIALOG",
  });

  const connectedServices = showAccountOptions
    ? TRACKER_SERVICES.filter((service) => Boolean(connections[service.id]))
    : [];
  const hasDisconnectedTrackers =
    showAccountOptions && TRACKER_SERVICES.some((service) => !connections[service.id]);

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
          <Dialog.Content ref={ref as any} className="extensions-dialog-content external-dialog">
            <div className="extensions-dialog-header">
              <Dialog.Title>Library source</Dialog.Title>
              <FocusableButton
                className="extensions-dialog-close"
                aria-label="Close source picker"
                onClick={onClose}
              >
                <LuX size={20} />
              </FocusableButton>
            </div>
            <Dialog.Description className="sr-only">
              Switch between Vega Library, connected account lists, and imported public lists.
            </Dialog.Description>

            <div className="external-dialog-scroll">
              <FocusableButton
                className={`external-action-row${activeSource.type === "local" ? " selected" : ""}`}
                onClick={() => {
                  onSelect({ type: "local" });
                  onClose();
                }}
              >
                <span className="external-provider-icon">
                  <LuBookmark size={17} />
                </span>
                <span className="external-action-row-copy">
                  <span>Vega Library</span>
                  <small>
                    {localCount} {localCount === 1 ? "title" : "titles"}
                  </small>
                </span>
                {activeSource.type === "local" && <LuCheck size={18} />}
              </FocusableButton>

              {connectedServices.length > 0 && (
                <>
                  <p className="external-section-label">Connected lists</p>
                  {connectedServices.map((service) => {
                    const account = connections[service.id as TrackerId];
                    const selected =
                      activeSource.type === "connected" && activeSource.service === service.id;
                    return (
                      <FocusableButton
                        key={service.id}
                        className={`external-action-row${selected ? " selected" : ""}`}
                        onClick={() => {
                          onSelect({ type: "connected", service: service.id });
                          onClose();
                        }}
                      >
                        <span className="external-provider-icon">
                          <TrackerLogo id={service.id} size={18} />
                        </span>
                        <span className="external-action-row-copy">
                          <span>{service.name}</span>
                          {account?.name && <small>@{account.name}</small>}
                        </span>
                        {selected && <LuCheck size={18} />}
                      </FocusableButton>
                    );
                  })}
                </>
              )}

              {importedLists.length > 0 && (
                <>
                  <p className="external-section-label">Imported lists</p>
                  {importedLists.map((list) => {
                    const selected =
                      activeSource.type === "imported" && activeSource.id === list.id;
                    return (
                      <div key={list.id} className="external-source-row">
                        <FocusableButton
                          className={`external-action-row${selected ? " selected" : ""}`}
                          onClick={() => {
                            onSelect({ type: "imported", id: list.id });
                            onClose();
                          }}
                        >
                          <span className="external-provider-icon">
                            <TrackerLogo id={list.service} size={18} />
                          </span>
                          <span className="external-action-row-copy">
                            <span>{list.name}</span>
                            {list.subtitle && <small>{list.subtitle}</small>}
                          </span>
                          {selected && <LuCheck size={18} />}
                        </FocusableButton>
                        <FocusableButton
                          className="external-icon-button"
                          aria-label={`Remove ${list.name}`}
                          title={`Remove ${list.name}`}
                          onClick={() => onRemoveImported(list)}
                        >
                          <LuTrash2 size={17} />
                        </FocusableButton>
                      </div>
                    );
                  })}
                </>
              )}
            </div>

            <div className="external-action-list">
              <FocusableButton
                className="external-action-row primary"
                onClick={() => {
                  onClose();
                  onOpenImport();
                }}
              >
                <LuListPlus size={18} />
                <span>Import public list</span>
              </FocusableButton>
              {hasDisconnectedTrackers && (
                <FocusableButton
                  className="external-action-row"
                  onClick={() => {
                    onClose();
                    onOpenConnectAccounts();
                  }}
                >
                  <LuUserPlus size={18} />
                  <span>Connect accounts</span>
                </FocusableButton>
              )}
            </div>
          </Dialog.Content>
        </DialogFocusProvider>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
