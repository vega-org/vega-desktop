import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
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
      <form className="tracking-actions" onSubmit={event => {
        event.preventDefault();
        setPage(1);
        if (input.trim() === query && page === 1) void results.refetch();
        else setQuery(input.trim());
      }}>
        <label className="tracking-field">
          Title to match
          <input value={input} onChange={event => setInput(event.target.value)} maxLength={200} />
        </label>
        <button className="theme-toggle-btn active" type="submit" disabled={!input.trim()}>Search</button>
        <FocusableButton className="theme-toggle-btn" onClick={onClose}>Close search</FocusableButton>
      </form>
      {results.isFetching && <p role="status">Searching…</p>}
      {results.isError && <p className="tracking-error" role="alert">{results.error.message}</p>}
      {!results.isFetching && results.data?.length === 0 && <p className="text-muted">No matches found.</p>}
      <div className="tracking-match-results">
        {results.data?.map(match => (
          <FocusableButton className="tracking-match-result" key={match.id} onClick={() => onChoose(match)}>
            <strong>{match.title}{match.year ? ` (${match.year})` : ""}</strong>
            {match.overview && <small>{match.overview}</small>}
          </FocusableButton>
        ))}
      </div>
      {(page > 1 || results.data?.length === 10) && (
        <div className="tracking-actions">
          <FocusableButton className="theme-toggle-btn" disabled={page === 1 || results.isFetching}
            onClick={() => setPage(value => value - 1)}>Previous</FocusableButton>
          <span className="text-muted">Page {page}</span>
          <FocusableButton className="theme-toggle-btn" disabled={results.data?.length !== 10 || results.isFetching}
            onClick={() => setPage(value => value + 1)}>Next</FocusableButton>
        </div>
      )}
    </div>
  );
}
