import type { QueryClient } from "@tanstack/react-query";
import { cacheStorage } from "../storage";
import { forgetLocalTracking } from "../tracking/manualTracking";
import useExternalListStore from "../zustand/externalListStore";
import useLocalContentStore from "../zustand/localContentStore";
import { localContentLink } from "./library";

/** Forget only the local index and its associations. Never delete files or remote watchlist items. */
export function forgetLocalImports(
  selectedLinks: ReadonlySet<string>,
  queryClient?: QueryClient,
): void {
  const titles = useLocalContentStore
    .getState()
    .titles.filter((title) => selectedLinks.has(localContentLink(title.id)));
  if (!titles.length) return;

  const links = new Set(titles.map((title) => localContentLink(title.id)));
  const localIds = new Set(titles.map((title) => title.id));

  const removedScopes = forgetLocalTracking(localIds);
  if (queryClient && removedScopes.length > 0) {
    const scopeSet = new Set(removedScopes);
    queryClient.removeQueries({
      queryKey: ["tracking-view"],
      predicate: ({ queryKey }) => typeof queryKey[5] === "string" && scopeSet.has(queryKey[5]),
    });
  }

  const external = useExternalListStore.getState();
  const attachmentKeys = Object.keys(external.attachments).filter((key) => {
    const attachment = external.attachments[key];
    return attachment?.provider === "local" && links.has(attachment.link);
  });
  if (attachmentKeys.length > 0) {
    external.detachItem(attachmentKeys[0], attachmentKeys.slice(1));
  }

  for (const title of titles) {
    for (const episode of title.episodes) {
      cacheStorage.delete(episode.uri);
    }
  }

  useLocalContentStore.getState().removeTitles(localIds);
}
