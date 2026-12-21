import React from "react";
import {
  CONTENT_TYPE_OPTIONS,
  SEASON_OPTIONS,
  TIME_PERIOD_LABELS,
  defaultAniListSort,
  getCurrentAnimeSeason,
  getGenreOptionsForService,
  getLanguageOptionsForSource,
  getSortOptionsForService,
  getSupportedFiltersForSource,
} from "../../lib/feed/feedFilterOptions";
import type {
  FeedCatalogFilters,
  FeedCatalogSource,
  FeedService,
  FeedTimePeriod,
} from "../../lib/feed/feedTypes";
import { FocusableButton } from "../layout/FocusableButton";

interface CatalogFilterControlsProps {
  service: FeedService;
  source: FeedCatalogSource;
  filters: FeedCatalogFilters;
  onChange: (next: FeedCatalogFilters) => void;
}

function defaultSortForSource(
  source: FeedCatalogSource,
  fallbackValue: string | undefined,
): string | undefined {
  if (source.kind === "tmdb-preset" && source.preset === "top_rated") {
    return "vote_average.desc";
  }
  if (source.kind === "anilist-preset") {
    return defaultAniListSort(source.preset);
  }
  return fallbackValue;
}

export const CatalogFilterControls: React.FC<CatalogFilterControlsProps> = ({
  service,
  source,
  filters,
  onChange,
}) => {
  const support = getSupportedFiltersForSource(source);
  const genreOptions = getGenreOptionsForService(service, source);
  const languageOptions = getLanguageOptionsForSource(source);
  const sortOptions = getSortOptionsForService(service, source);
  const customFilters =
    source.kind === "provider-catalog" ? source.customFilters ?? [] : [];
  const currentSeason = getCurrentAnimeSeason();

  const hasAny =
    support.contentType ||
    support.timePeriod ||
    support.season ||
    (support.genre && genreOptions.length > 0) ||
    support.year ||
    (support.language && languageOptions.length > 0) ||
    (support.sortBy && sortOptions.length > 0) ||
    customFilters.length > 0;

  if (!hasAny) return null;

  return (
    <>
      {support.contentType && (
        <div className="feed-option-group">
          <p className="feed-option-label">Content type</p>
          <div className="feed-chip-row">
            {CONTENT_TYPE_OPTIONS.filter(
              (opt) =>
                !support.allowedContentTypes ||
                support.allowedContentTypes.includes(opt.value),
            ).map((opt) => {
              const selected = (filters.contentType || "all") === opt.value;
              return (
                <FocusableButton
                  key={opt.value}
                  aria-pressed={selected}
                  className={`feed-chip ${selected ? "selected" : ""}`}
                  onClick={() => onChange({ ...filters, contentType: opt.value })}
                >
                  {opt.label}
                </FocusableButton>
              );
            })}
          </div>
        </div>
      )}

      {support.timePeriod && support.allowedTimePeriods && (
        <div className="feed-option-group">
          <p className="feed-option-label">Time period</p>
          <div className="feed-chip-row">
            {support.allowedTimePeriods.map((period: FeedTimePeriod) => {
              const selected = (filters.timePeriod || "week") === period;
              return (
                <FocusableButton
                  key={period}
                  aria-pressed={selected}
                  className={`feed-chip ${selected ? "selected" : ""}`}
                  onClick={() => onChange({ ...filters, timePeriod: period })}
                >
                  {TIME_PERIOD_LABELS[period]}
                </FocusableButton>
              );
            })}
          </div>
        </div>
      )}

      {support.season && (
        <div className="feed-option-group">
          <p className="feed-option-label">Season</p>
          <div className="feed-chip-row">
            <FocusableButton
              aria-pressed={!filters.season}
              className={`feed-chip ${!filters.season ? "selected" : ""}`}
              onClick={() =>
                onChange({ ...filters, season: undefined, seasonYear: undefined })
              }
            >
              Current
            </FocusableButton>
            {SEASON_OPTIONS.map((opt) => {
              const selected = filters.season === opt.value;
              return (
                <FocusableButton
                  key={opt.value}
                  aria-pressed={selected}
                  className={`feed-chip ${selected ? "selected" : ""}`}
                  onClick={() => onChange({ ...filters, season: opt.value })}
                >
                  {opt.label}
                </FocusableButton>
              );
            })}
          </div>
          <input
            type="text"
            inputMode="numeric"
            maxLength={4}
            className="feed-field-input"
            aria-label="Season year"
            placeholder={String(currentSeason.seasonYear)}
            value={filters.seasonYear ? String(filters.seasonYear) : ""}
            onChange={(event) => {
              const digits = event.target.value.replace(/\D/g, "");
              onChange({ ...filters, seasonYear: digits ? Number(digits) : undefined });
            }}
          />
        </div>
      )}

      {support.genre && genreOptions.length > 0 && (
        <div className="feed-option-group">
          <p className="feed-option-label">Genre</p>
          <div className="feed-chip-row">
            <FocusableButton
              aria-pressed={!filters.genre}
              className={`feed-chip ${!filters.genre ? "selected" : ""}`}
              onClick={() => onChange({ ...filters, genre: undefined })}
            >
              Any
            </FocusableButton>
            {genreOptions.map((opt) => {
              const selected = filters.genre === opt.value;
              return (
                <FocusableButton
                  key={opt.value}
                  aria-pressed={selected}
                  className={`feed-chip ${selected ? "selected" : ""}`}
                  onClick={() =>
                    onChange({
                      ...filters,
                      genre: selected ? undefined : opt.value,
                    })
                  }
                >
                  {opt.label}
                </FocusableButton>
              );
            })}
          </div>
        </div>
      )}

      {support.year && (
        <div className="feed-option-group">
          <p className="feed-option-label">Year (optional)</p>
          <input
            type="text"
            inputMode="numeric"
            maxLength={4}
            className="feed-field-input"
            aria-label="Release year"
            placeholder="e.g. 2024"
            value={filters.year ? String(filters.year) : ""}
            onChange={(event) => {
              const digits = event.target.value.replace(/\D/g, "");
              onChange({ ...filters, year: digits ? Number(digits) : undefined });
            }}
          />
        </div>
      )}

      {support.language && languageOptions.length > 0 && (
        <div className="feed-option-group">
          <p className="feed-option-label">Original language</p>
          <div className="feed-chip-row">
            <FocusableButton
              aria-pressed={!filters.language}
              className={`feed-chip ${!filters.language ? "selected" : ""}`}
              onClick={() => onChange({ ...filters, language: undefined })}
            >
              Any
            </FocusableButton>
            {languageOptions.map((opt) => {
              const selected = filters.language === opt.value;
              return (
                <FocusableButton
                  key={opt.value}
                  aria-pressed={selected}
                  className={`feed-chip ${selected ? "selected" : ""}`}
                  onClick={() =>
                    onChange({
                      ...filters,
                      language: selected ? undefined : opt.value,
                    })
                  }
                >
                  {opt.label}
                </FocusableButton>
              );
            })}
          </div>
        </div>
      )}

      {support.sortBy && sortOptions.length > 0 && (
        <div className="feed-option-group">
          <p className="feed-option-label">Sort order</p>
          <div className="feed-chip-row">
            {sortOptions.map((opt) => {
              const fallback = defaultSortForSource(source, sortOptions[0]?.value);
              const selected = (filters.sortBy || fallback) === opt.value;
              return (
                <FocusableButton
                  key={opt.value}
                  aria-pressed={selected}
                  className={`feed-chip ${selected ? "selected" : ""}`}
                  onClick={() => onChange({ ...filters, sortBy: opt.value })}
                >
                  {opt.label}
                </FocusableButton>
              );
            })}
          </div>
        </div>
      )}

      {customFilters.map((customFilter) => {
        const currentValue =
          filters.custom?.[customFilter.key] ?? customFilter.default;
        if (customFilter.type === "toggle") {
          const enabled = currentValue === true;
          return (
            <div key={`cf-${customFilter.key}`} className="feed-option-group">
              <p className="feed-option-label">{customFilter.label}</p>
              <div className="feed-chip-row">
                <FocusableButton
                  aria-pressed={!enabled}
                  className={`feed-chip ${!enabled ? "selected" : ""}`}
                  onClick={() =>
                    onChange({
                      ...filters,
                      custom: { ...filters.custom, [customFilter.key]: false },
                    })
                  }
                >
                  Off
                </FocusableButton>
                <FocusableButton
                  aria-pressed={enabled}
                  className={`feed-chip ${enabled ? "selected" : ""}`}
                  onClick={() =>
                    onChange({
                      ...filters,
                      custom: { ...filters.custom, [customFilter.key]: true },
                    })
                  }
                >
                  On
                </FocusableButton>
              </div>
            </div>
          );
        }
        const options = customFilter.options ?? [];
        if (options.length === 0) return null;
        return (
          <div key={`cf-${customFilter.key}`} className="feed-option-group">
            <p className="feed-option-label">{customFilter.label}</p>
            <div className="feed-chip-row">
              {options.map((opt) => {
                const selected = currentValue === opt.value;
                return (
                  <FocusableButton
                    key={opt.value}
                    aria-pressed={selected}
                    className={`feed-chip ${selected ? "selected" : ""}`}
                    onClick={() =>
                      onChange({
                        ...filters,
                        custom: {
                          ...filters.custom,
                          [customFilter.key]: opt.value,
                        },
                      })
                    }
                  >
                    {opt.label}
                  </FocusableButton>
                );
              })}
            </div>
          </div>
        );
      })}
    </>
  );
};
