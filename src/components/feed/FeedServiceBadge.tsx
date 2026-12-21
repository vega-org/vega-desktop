import React, { useState } from "react";
import { LuBookmark } from "react-icons/lu";
import type {
  FeedCatalog,
  FeedCatalogDraft,
  FeedService,
} from "../../lib/feed/feedTypes";
import useContentStore from "../../lib/zustand/contentStore";
import { TrackerLogo } from "../tracking/TrackerLogo";

export const FeedProviderIcon: React.FC<{
  uri?: string;
  name: string;
  size?: number;
}> = ({ uri, name, size = 20 }) => {
  const [failed, setFailed] = useState(false);
  const initial = (name.trim()[0] || "P").toUpperCase();
  if (uri && !failed) {
    return (
      <img
        src={uri}
        alt=""
        width={size}
        height={size}
        className="feed-provider-icon"
        style={{ width: size, height: size }}
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
      />
    );
  }
  return (
    <span
      className="feed-provider-icon feed-provider-icon-fallback"
      style={{ width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.55)) }}
      aria-hidden="true"
    >
      {initial}
    </span>
  );
};

export const FeedServiceBadge: React.FC<{
  service: FeedService;
  catalog?: Pick<FeedCatalog, "source"> | Pick<FeedCatalogDraft, "source">;
  size?: number;
}> = ({ service, catalog, size = 18 }) => {
  const installedProviders = useContentStore((state) => state.installedProviders);

  if (service === "library") {
    return <LuBookmark size={size} className="feed-service-badge-library" aria-hidden="true" />;
  }

  if (service === "provider") {
    const source =
      catalog?.source.kind === "provider-catalog" ? catalog.source : undefined;
    const live = source
      ? installedProviders.find((p) => p.value === source.providerValue)
      : undefined;
    return (
      <FeedProviderIcon
        uri={live?.icon || source?.providerIcon}
        name={live?.display_name || source?.providerName || "Provider"}
        size={size}
      />
    );
  }

  return <TrackerLogo id={service} size={size} />;
};
