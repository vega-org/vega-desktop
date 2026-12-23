import { Content } from "./zustand/contentStore";
import { Post } from "./providers/types";
import { providerManager } from "./services/ProviderManager";
import { isProviderLimitError } from "./services/providerErrors";

export interface HomePageData {
  title: string;
  Posts: Post[];
  filter: string;
  error?: string;
}

// Optimized version with better error handling
export const getHomePageDataOptimized = async (
  activeProvider: Content["provider"],
  signal: AbortSignal,
): Promise<HomePageData[]> => {
  console.log("Fetching data for provider:", activeProvider.display_name);

  const catalogs = await providerManager.getCatalog({
    providerValue: activeProvider.value,
    signal,
  });

  // Use Promise.allSettled for partial success
  const fetchPromises = catalogs.map(async (item) => {
    try {
      const data = await providerManager.getPosts({
        filter: item.filter,
        page: 1,
        providerValue: activeProvider.value,
        signal,
      });

      signal.throwIfAborted();

      console.log(`✅ Fetched ${data?.length || 0} posts for: ${item.title}`);

      return {
        title: item.title,
        Posts: data || [],
        filter: item.filter,
      };
    } catch (error) {
      signal.throwIfAborted();
      console.error(`❌ Failed to fetch ${item.title}:`, error);

      // Return partial data with error info instead of failing completely
      return {
        title: item.title,
        Posts: [],
        filter: item.filter,
        error: error instanceof Error ? error.message : "Unknown error",
        isLimitError: isProviderLimitError(error),
      };
    }
  });

  const results = await Promise.allSettled(fetchPromises);
  signal.throwIfAborted();

  // Extract successful results and log failures
  const homePageData: HomePageData[] = [];
  let successCount = 0;
  let failureCount = 0;
  let limitFailureCount = 0;
  let firstLimitMessage: string | undefined;

  results.forEach((result, index) => {
    if (result.status === "fulfilled") {
      const { isLimitError, ...entry } = result.value;
      homePageData.push(entry);
      if (entry.error !== undefined) {
        failureCount++;
        if (isLimitError) {
          limitFailureCount++;
          firstLimitMessage ??= entry.error;
        }
      } else if (entry.Posts.length > 0) {
        successCount++;
      }
    } else {
      failureCount++;
      const message = result.reason?.message || "Failed to load";
      if (isProviderLimitError(result.reason)) {
        limitFailureCount++;
        firstLimitMessage ??= message;
      }
      console.error(
        `Failed to process catalog ${catalogs[index].title}:`,
        result.reason,
      );

      // Add empty category to maintain layout
      homePageData.push({
        title: catalogs[index].title,
        Posts: [],
        filter: catalogs[index].filter,
        error: message,
      });
    }
  });

  console.log(
    `📊 Results: ${successCount} successful, ${failureCount} failed categories`,
  );

  // Ensure we have at least some data
  if (successCount === 0) {
    if (limitFailureCount > 0 && limitFailureCount === failureCount) {
      const error = new Error(
        firstLimitMessage || "Failed to load any content categories",
      );
      error.name = "ProviderLimitError";
      throw error;
    }
    throw new Error("Failed to load any content categories");
  }

  return homePageData;
};

// Keep original for backward compatibility
export const getHomePageData = getHomePageDataOptimized;
