import { Avatar, Style, type StyleDefinition, type StyleOptions } from '@dicebear/core/lite';
import crittersDef from '@dicebear/styles/critters.json' with { type: 'json' };
import catsDef from '@dicebear/styles/cats.json' with { type: 'json' };
import dogsDef from '@dicebear/styles/dogs.json' with { type: 'json' };
import planetsDef from '@dicebear/styles/planets.json' with { type: 'json' };
import voxelBotDef from '@dicebear/styles/voxel-bot.json' with { type: 'json' };
import moodsDef from '@dicebear/styles/moods.json' with { type: 'json' };
import thumbsDef from '@dicebear/styles/thumbs.json' with { type: 'json' };
import shapesDef from '@dicebear/styles/shapes.json' with { type: 'json' };
import botttsNeutralDef from '@dicebear/styles/bottts-neutral.json' with { type: 'json' };
import funEmojiDef from '@dicebear/styles/fun-emoji.json' with { type: 'json' };
import dylanDef from '@dicebear/styles/dylan.json' with { type: 'json' };
import loreleiNeutralDef from '@dicebear/styles/lorelei-neutral.json' with { type: 'json' };
import micahDef from '@dicebear/styles/micah.json' with { type: 'json' };
import pixelArtDef from '@dicebear/styles/pixel-art.json' with { type: 'json' };
import {
  ANIMATED_DICEBEAR_STYLE_IDS,
  DEFAULT_DICEBEAR_STYLE,
  DICEBEAR_STYLE_IDS,
  PRESET_ICON_IDS,
  type AnimatedDiceBearStyleId,
  type DiceBearStyleId,
  type LegacyPresetIconId,
  type PresetIconId,
} from './types';

export const DICEBEAR_SEED_MAX_LENGTH = 48;
export const DICEBEAR_SEED_REGEX = /^[a-zA-Z0-9._ -]{1,48}$/;

export interface DiceBearStyleOption {
  id: DiceBearStyleId;
  label: string;
  animated: boolean;
}

export const ANIMATED_DICEBEAR_STYLE_OPTIONS: ReadonlyArray<DiceBearStyleOption> = [
  { id: 'critters', label: 'Critters', animated: true },
  { id: 'cats', label: 'Cats', animated: true },
  { id: 'dogs', label: 'Dogs', animated: true },
  { id: 'planets', label: 'Planets', animated: true },
  { id: 'voxel-bot', label: 'Voxel Bot', animated: true },
  { id: 'moods', label: 'Moods', animated: true },
  { id: 'thumbs', label: 'Thumbs', animated: true },
  { id: 'shapes', label: 'Shapes', animated: true },
];

export const STATIC_DICEBEAR_STYLE_OPTIONS: ReadonlyArray<DiceBearStyleOption> = [
  { id: 'bottts-neutral', label: 'Bottts', animated: false },
  { id: 'fun-emoji', label: 'Emoji', animated: false },
  { id: 'dylan', label: 'Dylan', animated: false },
  { id: 'lorelei-neutral', label: 'Lorelei', animated: false },
  { id: 'micah', label: 'Micah', animated: false },
  { id: 'pixel-art', label: 'Pixel Art', animated: false },
];

export const DICEBEAR_STYLE_OPTIONS: ReadonlyArray<DiceBearStyleOption> = [
  ...ANIMATED_DICEBEAR_STYLE_OPTIONS,
  ...STATIC_DICEBEAR_STYLE_OPTIONS,
];

export interface PresetIconDefinition {
  id: PresetIconId;
  style: DiceBearStyleId;
  seed: string;
  label: string;
}

export const PRESET_ICONS: readonly PresetIconDefinition[] = [
  { id: 'thumbs:orbit', style: 'thumbs', seed: 'orbit', label: 'Orbit' },
  { id: 'critters:nova', style: 'critters', seed: 'nova', label: 'Nova' },
  { id: 'cats:luna', style: 'cats', seed: 'luna', label: 'Luna' },
  { id: 'dogs:buddy', style: 'dogs', seed: 'buddy', label: 'Buddy' },
  { id: 'planets:vega', style: 'planets', seed: 'vega', label: 'Vega' },
  { id: 'voxel-bot:spark', style: 'voxel-bot', seed: 'spark', label: 'Spark' },
  { id: 'moods:sunny', style: 'moods', seed: 'sunny', label: 'Sunny' },
  { id: 'shapes:prism', style: 'shapes', seed: 'prism', label: 'Prism' },
  { id: 'bottts-neutral:nova', style: 'bottts-neutral', seed: 'nova', label: 'Bottts' },
  { id: 'fun-emoji:sunny', style: 'fun-emoji', seed: 'sunny', label: 'Emoji' },
  { id: 'dylan:echo', style: 'dylan', seed: 'echo', label: 'Echo' },
  { id: 'micah:atlas', style: 'micah', seed: 'atlas', label: 'Atlas' },
];

export const LEGACY_PRESET_TO_DICEBEAR: Record<LegacyPresetIconId, `${DiceBearStyleId}:${string}`> = {
  'vega-orbit': 'thumbs:orbit',
  'vega-nova': 'bottts-neutral:nova',
  'vega-eclipse': 'fun-emoji:sunny',
  'vega-prism': 'shapes:prism',
  'vega-comet': 'thumbs:comet',
  'vega-nebula': 'lorelei-neutral:luna',
  'vega-aurora': 'dylan:echo',
  'vega-pulse': 'bottts-neutral:spark',
  'vega-quasar': 'micah:atlas',
  'vega-zenith': 'dylan:kairo',
  'vega-horizon': 'pixel-art:pixel',
  'vega-starlight': 'micah:zephyr',
};

const STYLE_DEFINITIONS: Record<DiceBearStyleId, StyleDefinition> = {
  critters: crittersDef as unknown as StyleDefinition,
  cats: catsDef as unknown as StyleDefinition,
  dogs: dogsDef as unknown as StyleDefinition,
  planets: planetsDef as unknown as StyleDefinition,
  'voxel-bot': voxelBotDef as unknown as StyleDefinition,
  moods: moodsDef as unknown as StyleDefinition,
  thumbs: thumbsDef as unknown as StyleDefinition,
  shapes: shapesDef as unknown as StyleDefinition,
  'bottts-neutral': botttsNeutralDef as unknown as StyleDefinition,
  'fun-emoji': funEmojiDef as unknown as StyleDefinition,
  dylan: dylanDef as unknown as StyleDefinition,
  'lorelei-neutral': loreleiNeutralDef as unknown as StyleDefinition,
  micah: micahDef as unknown as StyleDefinition,
  'pixel-art': pixelArtDef as unknown as StyleDefinition,
};

const PASTEL_BG_STYLES = new Set<DiceBearStyleId>(['lorelei-neutral', 'micah', 'pixel-art']);
const SOFT_PASTEL_BACKGROUNDS = ['#b6e3f4', '#c0aede', '#d1d4f9', '#ffd5dc', '#ffdfbf', '#e2f0cb'];
const SVG_CACHE_LIMIT = 128;
const svgCache = new Map<string, string>();
const dataUriCache = new Map<string, string>();
const styleInstanceCache = new Map<DiceBearStyleId, Style<unknown>>();

function getStyleInstance(style: DiceBearStyleId): Style<unknown> {
  const cached = styleInstanceCache.get(style);
  if (cached) return cached;
  const instance = new Style(STYLE_DEFINITIONS[style]);
  styleInstanceCache.set(style, instance);
  return instance;
}

const MAX_AVATAR_URL_LENGTH = 2048;

export function isAnimatedDiceBearStyle(value: string): value is AnimatedDiceBearStyleId {
  return (ANIMATED_DICEBEAR_STYLE_IDS as readonly string[]).includes(value);
}

export function isDiceBearStyleId(value: string): value is DiceBearStyleId {
  return (DICEBEAR_STYLE_IDS as readonly string[]).includes(value);
}

export function sanitizeDiceBearSeed(raw: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9._ -]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, DICEBEAR_SEED_MAX_LENGTH)
    .trim();
  return cleaned || 'orbit';
}

export function makeDiceBearPresetId(style: DiceBearStyleId, seed: string): string {
  return `${style}:${sanitizeDiceBearSeed(seed)}`;
}

export function parseDiceBearPresetId(
  value?: string | null,
): { style: DiceBearStyleId; seed: string } {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) {
    return { style: DEFAULT_DICEBEAR_STYLE, seed: 'orbit' };
  }
  const mapped = (LEGACY_PRESET_TO_DICEBEAR as Record<string, string | undefined>)[trimmed];
  const canonical = mapped ?? trimmed;
  const sep = canonical.indexOf(':');
  if (sep > 0) {
    const style = canonical.slice(0, sep);
    const seed = canonical.slice(sep + 1);
    if (isDiceBearStyleId(style)) {
      return { style, seed: sanitizeDiceBearSeed(seed) };
    }
  }
  return { style: DEFAULT_DICEBEAR_STYLE, seed: 'orbit' };
}

export function isPresetIconId(value: string): value is PresetIconId {
  return (PRESET_ICON_IDS as readonly string[]).includes(value);
}

export function renderDiceBearSvg(presetId?: string | null): string {
  const { style, seed } = parseDiceBearPresetId(presetId);
  const key = `${style}:${seed}`;
  const cached = svgCache.get(key);
  if (cached) return cached;

  const options: StyleOptions<Record<string, unknown>> = PASTEL_BG_STYLES.has(style)
    ? { seed, backgroundColor: SOFT_PASTEL_BACKGROUNDS }
    : { seed };
  const svg = new Avatar(getStyleInstance(style), options).toString();
  if (svgCache.size >= SVG_CACHE_LIMIT) {
    const oldest = svgCache.keys().next().value;
    if (oldest) svgCache.delete(oldest);
  }
  svgCache.set(key, svg);
  return svg;
}

export function renderDiceBearDataUri(presetId?: string | null): string {
  const { style, seed } = parseDiceBearPresetId(presetId);
  const key = `${style}:${seed}`;
  const cached = dataUriCache.get(key);
  if (cached) return cached;

  const svg = renderDiceBearSvg(key);
  const uri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  if (dataUriCache.size >= SVG_CACHE_LIMIT) {
    const oldest = dataUriCache.keys().next().value;
    if (oldest) dataUriCache.delete(oldest);
  }
  dataUriCache.set(key, uri);
  return uri;
}

const PRIVATE_IPV4_RANGES = [
  /^0\./,
  /^10\./,
  /^127\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
];

function isBlockedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower === '::1' ||
    lower === '::' ||
    lower.startsWith('fc') ||
    lower.startsWith('fd') ||
    lower.startsWith('fe80')
  ) {
    return true;
  }
  return PRIVATE_IPV4_RANGES.some((re) => re.test(lower));
}

export function validateCustomAvatarUrl(raw: string): {
  ok: boolean;
  url?: string;
  error?: string;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: 'Enter an image URL' };
  }
  if (trimmed.length > MAX_AVATAR_URL_LENGTH) {
    return { ok: false, error: 'Image URL is too long' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Enter a valid HTTPS image URL' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Avatar URL must use HTTPS' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Avatar URL must not include credentials' };
  }
  if (isBlockedHost(parsed.hostname)) {
    return { ok: false, error: 'Avatar URL must point to a public host' };
  }
  return { ok: true, url: parsed.toString() };
}

export async function buildGravatarUrl(email: string, size = 160): Promise<string> {
  const normalized = email.trim().toLowerCase();
  const data = new TextEncoder().encode(normalized);
  const digest = await crypto.subtle.digest('SHA-256', data);
  const hash = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `https://gravatar.com/avatar/${hash}?s=${size}&d=404`;
}
