export const getErrorMessage = (error: unknown, fallback = "Unknown error") => {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === "string" && error) {
    return error;
  }
  try {
    return JSON.stringify(error) || fallback;
  } catch {
    return fallback;
  }
};

export const isProviderLimitError = (error: unknown): boolean =>
  error instanceof Error && error.name === "ProviderLimitError";

export const isNonRetryableProviderError = (error: unknown): boolean =>
  error instanceof Error &&
  (error.name === "AbortError" || error.name === "ProviderLimitError");
