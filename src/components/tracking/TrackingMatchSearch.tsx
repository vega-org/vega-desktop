import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { LuClapperboard, LuSearch, LuX } from "react-icons/lu";
import { FocusableButton } from "../layout/FocusableButton";
import { trackerFor } from "../../lib/tracking/manualTracking";
import type { TrackerConnection } from "../../lib/tracking/trackerAccounts";
import type { TrackingMatch, TrackingTitle } from "../../lib/tracking/types";

export function TrackingMatchSearch({
  connection, title, onChoose, onClose,
}: {
  connection: TrackerConnection;
  title: TrackingTitle;
  onChoose: (match: TrackingMatch) => void;
  onClose: () => void;
}) {
  const [input, setInput] = useState(title.title);
  const [query, setQuery] = useState(title.title.trim());
  const [page, setPage] = useState(1);
  const results = useQuery({
    queryKey: ["tracking-search", connection.service, connection.name, connection.revision, title.kind, query, page],
    queryFn: ({ signal }) => trackerFor(connection.service).search(connection, title, query, page, signal),
    enabled: Boolean(query),
    gcTime: 0,
  });

  return (
    <div className="tracking-match-search">
      <form className="tracking-search-form" onSubmit={event => {
        event.preventDefault();
        setPage(1);
        if (input.trim() === query && page === 1) void results.refetch();
        else setQuery(input.trim());
      }}>
        <label className="tracking-search-input">
          <LuSearch size={16} aria-hidden="true" />
          <input aria-label="Title to match" placeholder="Search for the right title" value={input}
            onChange={event => setInput(event.target.value)} maxLength={200} />
        </label>
        <button className="tracking-secondary-btn" type="submit" disabled={!input.trim()}>Search</button>
        <FocusableButton className="tracking-icon-btn" aria-label="Close search" title="Close search" onClick={onClose}>
          <LuX size={17} />
        </FocusableButton>
      </form>
      {results.isFetching && !results.data && (
        <div className="tracking-match-results" role="status" aria-label="Searching">
          {[0, 1, 2].map(key => (
            <div className="tracking-match-result tracking-skeleton-lines" key={key} aria-hidden="true">
              <span className="tracking-skeleton" style={{ width: "50%", height: 16 }} />
              <span className="tracking-skeleton" style={{ width: "92%", height: 12 }} />
              <span className="tracking-skeleton" style={{ width: "70%", height: 12 }} />
            </div>
          ))}
        </div>
      )}
      {results.isError && <p className="tracking-error" role="alert">{results.error.message}</p>}
      {!results.isFetching && results.data?.length === 0 && <p className="tracking-note">No matches found.</p>}
      <div className="tracking-match-results">
        {results.data?.map(match => (
          <FocusableButton className="tracking-match-result has-poster" key={match.id} onClick={() => onChoose(match)}>
            <span className="tracking-match-poster">
              {match.poster ? <img src={match.poster} alt="" loading="lazy" /> : <LuClapperboard size={18} />}
            </span>
            <span className="tracking-match-text">
              <strong>{match.title}{match.year ? ` (${match.year})` : ""}</strong>
              {match.overview && <small>{match.overview}</small>}
            </span>
          </FocusableButton>
        ))}
      </div>
      {(page > 1 || results.data?.length === 10) && (
        <div className="tracking-search-pages">
          <FocusableButton className="tracking-link-btn" disabled={page === 1 || results.isFetching}
            onClick={() => setPage(value => value - 1)}>Previous</FocusableButton>
          <span className="text-muted">Page {page}</span>
          <FocusableButton className="tracking-link-btn" disabled={results.data?.length !== 10 || results.isFetching}
            onClick={() => setPage(value => value + 1)}>Next</FocusableButton>
        </div>
      )}
    </div>
  );
}
