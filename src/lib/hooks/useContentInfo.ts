import useMetadataOverrideStore, {metadataOverrideKey, applyMetadataOverride} from '../zustand/metadataOverrideStore';
import useLocalContentStore from '../zustand/localContentStore';
import {localContentId, localContentInfo} from '../localContent/library';
import {scanEpisodes} from '../localContent/model';
import {listLocalFolder} from '../localContent/files';
import {useEffect} from 'react';
import {useQuery} from '@tanstack/react-query';
import {providerManager} from '../services/ProviderManager';
import {cacheStorage} from '../storage';
import axios from 'axios';

const getContentInfoCacheKey = (link: string, providerValue: string) =>
  `contentInfo:${providerValue}:${link}`;

const getEnhancedMetadataCacheKey = (imdbId: string, type: string) =>
  `enhancedMeta:${type}:${imdbId}`;

// Hook for fetching content info/metadata
export const useContentInfo = (link: string, providerValue: string, enabled = true) => {
  const cacheKey = getContentInfoCacheKey(link, providerValue);
  const query = useQuery({
    queryKey: ['contentInfo', link, providerValue],
    queryFn: async () => {
      console.log('Fetching content info for:', link);

      const data = await providerManager.getMetaData({
        link,
        provider: providerValue,
      });
      if (!data || (!data?.title && !data?.synopsis && !data?.image)) {
        throw new Error('Error: No data returned from provider');
      }

      return data;
    },
    enabled: enabled && !!link && !!providerValue,
    staleTime: 0,
    gcTime: 60 * 60 * 1000, // 1 hour
    retry: 2,
    initialData: () => {
      if (!enabled) return undefined;
      const cached =
        cacheStorage.getString(cacheKey) || cacheStorage.getString(link);
      if (cached) {
        try {
          return JSON.parse(cached);
        } catch {
          return undefined;
        }
      }
      return undefined;
    },
    initialDataUpdatedAt: 0,
    refetchOnMount: 'always',
  });

  useEffect(() => {
    if (query.data) {
      cacheStorage.setString(cacheKey, JSON.stringify(query.data));
    }
  }, [cacheKey, query.data]);

  return query;
};

// Hook for fetching enhanced metadata from Stremio
export const useEnhancedMetadata = (
  imdbId: string,
  type: string,
  enabled = false,
) => {
  const cacheKey = getEnhancedMetadataCacheKey(imdbId, type);
  const query = useQuery({
    queryKey: ['enhancedMeta', imdbId, type],
    queryFn: async () => {
      console.log('Fetching enhanced metadata for:', imdbId);
      try {
        // Validate imdbId and type
        if (!imdbId || !type) {
          return null;
        }
        const response = await axios.get(
          `https://v3-cinemeta.strem.io/meta/${type}/${imdbId}.json`,
          {timeout: 10000},
        );
        return response.data?.meta ?? null;
      } catch (error) {
        console.log('Error fetching enhanced metadata:', error);
        return null;
      }
    },
    enabled: enabled && !!imdbId && !!type,
    staleTime: 0, // Instantly revalidate in background
    gcTime: 2 * 60 * 60 * 1000, // 2 hours
    retry: 1, // Don't retry too much for external API
    initialData: () => {
      if (!enabled) {
        return undefined;
      }
      const cached =
        cacheStorage.getString(cacheKey) || cacheStorage.getString(imdbId);
      if (cached) {
        try {
          return JSON.parse(cached);
        } catch {
          return undefined;
        }
      }
      return undefined;
    },
    initialDataUpdatedAt: 0,
    refetchOnMount: 'always',
  });

  useEffect(() => {
    if (query.data && imdbId) {
      cacheStorage.setString(cacheKey, JSON.stringify(query.data));
      cacheStorage.setString(imdbId, JSON.stringify(query.data));
    }
  }, [cacheKey, imdbId, query.data]);

  return query;
};

// Combined hook for both info and metadata
export const useContentDetails = (link: string, providerValue: string) => {
  const localId = localContentId(link);
  const localTitle = useLocalContentStore(state => state.titles.find(title => title.id === localId));
  // First, get the basic content info
  const {
    data: providerInfo,
    isLoading: infoLoading,
    isFetching: infoFetching,
    error: infoError,
    refetch: refetchInfo,
  } = useContentInfo(link, providerValue, !localId);

  const manualMetadata = useMetadataOverrideStore(state => state.overrides[metadataOverrideKey(providerValue, link)]);
  const info = providerInfo ? applyMetadataOverride(providerInfo, manualMetadata) : undefined;
  const imdbId = info?.imdbId || '';
  const contentType = info?.type || '';
  const shouldPopulateMeta = !manualMetadata && info?.populateMeta === true;

  // Only enrich providers that explicitly opt in to Cinemeta metadata.
  const {
    data: enhancedMeta,
    isLoading: enhancedMetaLoading,
    isFetching: enhancedMetaFetching,
    refetch: refetchMeta,
  } = useEnhancedMetadata(imdbId, contentType, shouldPopulateMeta);
  const meta = manualMetadata ? {...manualMetadata, name: manualMetadata.title, imdbRating: manualMetadata.rating, genre: manualMetadata.genres} : shouldPopulateMeta ? enhancedMeta : null;
  const metaLoading = shouldPopulateMeta && enhancedMetaLoading;
  const metaFetching = shouldPopulateMeta && enhancedMetaFetching;

  if (localId) return {
    info: localTitle ? localContentInfo(localTitle) : undefined,
    meta: localTitle?.metadata ? {
      ...localTitle.metadata, name: localTitle.metadata.title,
      imdbRating: localTitle.metadata.rating, genre: localTitle.metadata.genres,
    } : null,
    localTitle,
    isLoading: false,
    isRefetching: false,
    error: localTitle ? null : new Error('This local title is no longer in the library.'),
    refetch: async () => {
      if (!localTitle) return;
      const episodes = await scanEpisodes(localTitle.folderUri, listLocalFolder, undefined, !localTitle.rootFilesOnly);
      useLocalContentStore.getState().saveTitles([{...localTitle, episodes}]);
    },
  };

  return {
    localTitle: undefined,
    info,
    meta,
    isLoading: infoLoading || metaLoading,
    isRefetching: infoFetching || metaFetching,
    error: infoError,
    refetch: async () => {
      await refetchInfo();
      if (shouldPopulateMeta && imdbId && contentType) {
        await refetchMeta();
      }
    },
  };
};
