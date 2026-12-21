import React from "react";
import { TrackerLogo } from "../tracking/TrackerLogo";
import "./TmdbAttribution.css";

export const TmdbAttribution: React.FC<{ compact?: boolean }> = ({ compact = false }) => (
  <footer
    className={`feed-tmdb-attribution ${compact ? "is-compact" : ""}`}
    aria-label="TMDB attribution"
  >
    <TrackerLogo id="tmdb" size={compact ? 18 : 24} />
    <span>
      Vega uses TMDB and the TMDB APIs but is not endorsed, certified, or
      otherwise approved by TMDB.
    </span>
  </footer>
);
