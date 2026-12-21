import { GITHUB_REPO, isNewerVersion } from "./releaseNotes";

export const DESKTOP_UPDATE_POLICY_URL =
  `https://cdn.jsdelivr.net/gh/${GITHUB_REPO}@main/desktop-update-policy.json`;
export const DEFAULT_DESKTOP_RELEASE_URL =
  `https://github.com/${GITHUB_REPO}/releases/latest`;
const MAX_POLICY_SIZE = 16_384;
const FETCH_TIMEOUT_MS = 8_000;

export type DesktopDistribution = "github" | "standalone" | "msstore" | "webos";

export interface DesktopMandatoryUpdatePolicy {
  minVersion: string;
  title: string;
  message: string;
  releaseUrl: string;
}

const ALLOWED_DISTRIBUTIONS = new Set<DesktopDistribution>([
  "github",
  "standalone",
  "msstore",
  "webos",
]);

const SEMVER_PATTERN = /^\d+\.\d+(?:\.\d+)?$/;

const asObject = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const validText = (value: unknown, limit: number): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= limit;

function validHttpsUrl(value: unknown): string | undefined {
  if (
    !validText(value, 2048) ||
    !/^https:\/\/[^\s/\\?#@]+(?:[/?#]|$)/.test(value) ||
    /[\s\\]/.test(value)
  ) {
    return undefined;
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.hostname ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

export function getCurrentDesktopDistribution(): DesktopDistribution {
  if (import.meta.env?.VITE_IS_MS_STORE === "true") return "msstore";
  if (import.meta.env?.VITE_TV_HOST === "webos") return "webos";
  return "github";
}

/**
 * Validates a desktop-only mandatory update policy. Mobile-only payloads
 * (`mandatoryUpdate`) and Android version codes are deliberately ignored.
 */
export function getMatchingDesktopMandatoryUpdate(
  data: unknown,
  installedVersion: string,
  distribution: DesktopDistribution,
): DesktopMandatoryUpdatePolicy | undefined {
  const raw = asObject(asObject(data)?.desktopMandatoryUpdate);
  if (!raw) return undefined;

  const { minVersion, title, message, releaseUrl, distributions } = raw;
  if (typeof minVersion !== "string" || !SEMVER_PATTERN.test(minVersion.trim())) {
    return undefined;
  }
  if (!SEMVER_PATTERN.test(installedVersion.trim())) {
    return undefined;
  }
  if (title !== undefined && !validText(title, 100)) return undefined;
  if (message !== undefined && !validText(message, 2000)) return undefined;

  const parsedUrl = releaseUrl !== undefined ? validHttpsUrl(releaseUrl) : DEFAULT_DESKTOP_RELEASE_URL;
  if (!parsedUrl) return undefined;

  if (distributions !== undefined) {
    if (
      !Array.isArray(distributions) ||
      distributions.length === 0 ||
      distributions.length > ALLOWED_DISTRIBUTIONS.size ||
      new Set(distributions).size !== distributions.length ||
      distributions.some(item => !ALLOWED_DISTRIBUTIONS.has(item as DesktopDistribution)) ||
      !distributions.includes(distribution)
    ) {
      return undefined;
    }
  }

  if (!isNewerVersion(minVersion.trim(), installedVersion.trim())) {
    return undefined;
  }

  return {
    minVersion: minVersion.trim(),
    title: validText(title, 100) ? title.trim() : "Update required",
    message: validText(message, 2000)
      ? message.trim()
      : "A newer version of Vega Desktop is required to continue. Please update now.",
    releaseUrl: parsedUrl,
  };
}

export async function fetchDesktopUpdatePolicy(
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) return undefined;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, FETCH_TIMEOUT_MS);
  try {
    const response = await fetchImpl(DESKTOP_UPDATE_POLICY_URL, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return undefined;
    const text = await response.text();
    if (controller.signal.aborted || text.length > MAX_POLICY_SIZE) {
      return undefined;
    }
    return JSON.parse(text);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}
