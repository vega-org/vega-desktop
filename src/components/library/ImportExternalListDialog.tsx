import React, { useEffect, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useQueryClient } from "@tanstack/react-query";
import { LuLoaderCircle, LuX } from "react-icons/lu";
import { useDialogFocusBoundary } from "../../lib/hooks/useDialogFocusBoundary";
import { previewAndResolveImport } from "../../lib/library/externalListApi";
import { writeCachedExternalList } from "../../lib/library/externalListCache";
import { detectServiceFromInput } from "../../lib/library/externalListParser";
import {
  librarySourceKey,
  type ExternalListService,
  type ImportedListConfig,
} from "../../lib/library/externalListTypes";
import useExternalListStore from "../../lib/zustand/externalListStore";
import { FocusableButton } from "../layout/FocusableButton";
import { FocusableInput } from "../layout/FocusableInput";
import { TrackerLogo } from "../tracking/TrackerLogo";
import "./ExternalLibrary.css";

interface ImportExternalListDialogProps {
  open: boolean;
  onClose: () => void;
  onImported: (config: ImportedListConfig) => void;
}

const SERVICES: ReadonlyArray<{
  id: ExternalListService;
  label: string;
  hint: string;
  placeholder: string;
}> = [
  {
    id: "trakt",
    label: "Trakt",
    hint: "Paste a Trakt list URL (trakt.tv/users/.../lists/... or trakt.tv/lists/...) or a public username.",
    placeholder: "Trakt list URL or username",
  },
  {
    id: "myanimelist",
    label: "MyAnimeList",
    hint: "Paste a MyAnimeList profile/animelist URL or a public username.",
    placeholder: "MAL animelist URL or username",
  },
  {
    id: "anilist",
    label: "AniList",
    hint: "Paste an AniList user/animelist URL or a public username.",
    placeholder: "AniList user URL or username",
  },
];

export const ImportExternalListDialog: React.FC<ImportExternalListDialogProps> = ({
  open,
  onClose,
  onImported,
}) => {
  const queryClient = useQueryClient();
  const addImportedList = useExternalListStore((state) => state.addImportedList);

  const [service, setService] = useState<ExternalListService>("trakt");
  const [input, setInput] = useState("");
  const [customName, setCustomName] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const { ref, DialogFocusProvider } = useDialogFocusBoundary({
    isOpen: open,
    focusKey: "IMPORT_EXTERNAL_LIST_DIALOG",
  });

  useEffect(() => {
    if (!open) return;
    setService("trakt");
    setInput("");
    setCustomName("");
    setError("");
    setLoading(false);
  }, [open]);

  const handleInputChange = (value: string) => {
    setInput(value);
    if (error) setError("");
    const detected = detectServiceFromInput(value);
    if (detected) setService(detected);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (loading || !input.trim()) return;
    setLoading(true);
    setError("");
    try {
      const { configDraft, initialData } = await previewAndResolveImport(
        service,
        input,
        customName,
      );
      const created = addImportedList(configDraft);
      const source = { type: "imported" as const, id: created.id };
      queryClient.setQueryData(["external-list", librarySourceKey(source)], initialData);
      writeCachedExternalList({ source }, initialData);
      onImported(created);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Failed to import list.");
    } finally {
      setLoading(false);
    }
  };

  const activeMeta = SERVICES.find((item) => item.id === service) ?? SERVICES[0];
  const canImport = !loading && input.trim().length > 0;

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(value) => {
        if (!value && !loading) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="extensions-dialog-overlay" />
        <DialogFocusProvider>
          <Dialog.Content ref={ref as any} className="extensions-dialog-content external-dialog">
            <div className="extensions-dialog-header">
              <Dialog.Title>Import public list</Dialog.Title>
              <FocusableButton
                className="extensions-dialog-close"
                aria-label="Close import dialog"
                disabled={loading}
                onClick={onClose}
              >
                <LuX size={20} />
              </FocusableButton>
            </div>
            <Dialog.Description className="local-content-hint">
              {activeMeta.hint}
            </Dialog.Description>

            <form className="external-form-fields" onSubmit={(event) => void handleSubmit(event)}>
              <div className="external-service-tabs" role="tablist" aria-label="External list service">
                {SERVICES.map((item) => {
                  const selected = item.id === service;
                  return (
                    <FocusableButton
                      key={item.id}
                      role="tab"
                      aria-selected={selected}
                      className={`external-service-tab${selected ? " selected" : ""}`}
                      disabled={loading}
                      onClick={() => {
                        setService(item.id);
                        if (error) setError("");
                      }}
                    >
                      <TrackerLogo id={item.id} size={18} />
                      <span>{item.label}</span>
                    </FocusableButton>
                  );
                })}
              </div>

              <label className="external-field-label">
                URL or username
                <FocusableInput
                  wrapperClassName="extension-dialog-input"
                  value={input}
                  onChange={(event) => handleInputChange(event.target.value)}
                  placeholder={activeMeta.placeholder}
                  aria-label="List URL or username"
                  disabled={loading}
                  autoFocus
                />
              </label>

              <label className="external-field-label">
                Display name (optional)
                <FocusableInput
                  wrapperClassName="extension-dialog-input"
                  value={customName}
                  onChange={(event) => setCustomName(event.target.value)}
                  placeholder="Optional custom name"
                  aria-label="Custom list name"
                  maxLength={60}
                  disabled={loading}
                />
              </label>

              {error && (
                <p className="external-field-error" role="alert">
                  {error}
                </p>
              )}

              <div className="extensions-dialog-actions">
                <FocusableButton
                  className="dialog-text-button"
                  disabled={loading}
                  onClick={onClose}
                >
                  Cancel
                </FocusableButton>
                <FocusableButton
                  type="submit"
                  className="dialog-primary-button"
                  disabled={!canImport}
                >
                  {loading && <LuLoaderCircle className="spin" size={16} />}
                  {loading ? "Importing…" : "Import"}
                </FocusableButton>
              </div>
            </form>
          </Dialog.Content>
        </DialogFocusProvider>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
