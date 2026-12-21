import React from "react";
import type {
  FeedCatalogDraft,
  FeedCatalogSource,
} from "../../lib/feed/feedTypes";
import { previewTmdbPublicList } from "../../lib/feed/tmdbCatalogApi";
import { previewAndResolveImport } from "../../lib/library/externalListApi";
import type { ExternalListService } from "../../lib/library/externalListTypes";
import { FocusableButton } from "../layout/FocusableButton";
import type { AddCatalogDbService } from "./addCatalogHelpers";

function importPlaceholder(service: AddCatalogDbService): string {
  switch (service) {
    case "tmdb":
      return "TMDB list URL or ID (e.g. 8276511)";
    case "trakt":
      return "Trakt list URL, slug or @username";
    case "myanimelist":
      return "MyAnimeList username";
    case "anilist":
      return "AniList username or @username";
  }
}

function buildPublicListSource(
  resolvedDraft: Awaited<ReturnType<typeof previewAndResolveImport>>["configDraft"],
): FeedCatalogSource {
  const { target } = resolvedDraft;
  if (target.type === "anilist-user") {
    return {
      kind: "anilist-public-list",
      username: target.username,
      listFilter: target.listFilter,
    };
  }
  if (target.type === "mal-user") {
    return { kind: "mal-public-list", username: target.username };
  }
  return { kind: "trakt-public-list", target };
}

export async function resolvePublicCatalogDraft(
  service: AddCatalogDbService,
  rawInput: string,
  customName: string,
): Promise<FeedCatalogDraft> {
  const trimmedName = customName.trim();
  if (service === "tmdb") {
    const res = await previewTmdbPublicList(rawInput);
    return {
      name: trimmedName || res.resolvedName || res.defaultName,
      service: "tmdb",
      source: { kind: "tmdb-list", listId: res.listId },
    };
  }
  const extService: ExternalListService = service;
  const res = await previewAndResolveImport(
    extService,
    rawInput,
    trimmedName || undefined,
  );
  return {
    name: trimmedName || res.configDraft.name,
    service: extService,
    source: buildPublicListSource(res.configDraft),
  };
}

interface CatalogPublicImportSectionProps {
  service: AddCatalogDbService;
  value: string;
  busy: boolean;
  canAutoFillName: boolean;
  onChangeText: (text: string) => void;
  onAutoFillName: (suggestedName: string) => void;
  onBusyChange: (busy: boolean) => void;
  onError: (message: string) => void;
}

export const CatalogPublicImportSection: React.FC<CatalogPublicImportSectionProps> = ({
  service,
  value,
  busy,
  canAutoFillName,
  onChangeText,
  onAutoFillName,
  onBusyChange,
  onError,
}) => {
  const handleFind = () => {
    if (busy) return;
    const raw = value.trim();
    if (!raw) {
      onError("Enter a public list URL, ID or username.");
      return;
    }
    onError("");
    onBusyChange(true);
    resolvePublicCatalogDraft(service, raw, "")
      .then((draft) => {
        if (canAutoFillName) onAutoFillName(draft.name);
      })
      .catch((err) => {
        onError(
          err instanceof Error ? err.message : "Could not load public list.",
        );
      })
      .finally(() => onBusyChange(false));
  };

  return (
    <div className="feed-option-group">
      <p className="feed-option-label">List URL, ID or username</p>
      <div className="feed-inline-input-row">
        <input
          type="text"
          className="feed-field-input"
          aria-label="Public list input"
          placeholder={importPlaceholder(service)}
          value={value}
          onChange={(event) => onChangeText(event.target.value)}
        />
        <FocusableButton
          className="feed-btn"
          disabled={busy}
          onClick={handleFind}
        >
          Find
        </FocusableButton>
      </div>
    </div>
  );
};
