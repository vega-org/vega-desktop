import { create } from 'zustand';

export type AppUpdateKind = 'native' | 'ota';

export type AppUpdateStage =
  | 'idle'
  | 'available'
  | 'downloading'
  | 'installing'
  | 'installed'
  | 'error';

export interface AppUpdateProgress {
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
}

export interface AppUpdateInfo {
  kind?: AppUpdateKind;
  currentVersion: string;
  targetVersion: string;
  releaseNotes: string;
  releaseUrl: string;
  canAutoDownload: boolean;
  mandatory?: boolean;
  restoreFocusKey?: string;
}

interface AppUpdateState {
  kind: AppUpdateKind;
  stage: AppUpdateStage;
  isChecking: boolean;
  checkingCount: number;
  currentVersion: string;
  targetVersion: string;
  releaseNotes: string;
  releaseUrl: string;
  canAutoDownload: boolean;
  mandatory: boolean;
  progress: AppUpdateProgress;
  errorMessage: string | null;
  restoreFocusKey?: string;
  setChecking: (isChecking: boolean) => void;
  showAvailable: (info: AppUpdateInfo) => void;
  setDownloading: () => void;
  updateProgress: (progress: AppUpdateProgress) => void;
  setInstalling: () => void;
  setInstalled: () => void;
  setError: (errorMessage: string) => void;
  reset: () => void;
}

const initialProgress: AppUpdateProgress = {
  downloadedBytes: 0,
  totalBytes: null,
  percent: null,
};

const initialState = {
  kind: 'native' as AppUpdateKind,
  stage: 'idle' as AppUpdateStage,
  isChecking: false,
  checkingCount: 0,
  currentVersion: '',
  targetVersion: '',
  releaseNotes: '',
  releaseUrl: '',
  canAutoDownload: true,
  mandatory: false,
  progress: initialProgress,
  errorMessage: null as string | null,
  restoreFocusKey: undefined as string | undefined,
};

export const useAppUpdateStore = create<AppUpdateState>((set) => ({
  ...initialState,
  setChecking: (isChecking) =>
    set((state) => {
      const checkingCount = Math.max(0, state.checkingCount + (isChecking ? 1 : -1));
      return { checkingCount, isChecking: checkingCount > 0 };
    }),
  showAvailable: (info) =>
    set({
      kind: info.kind ?? 'native',
      stage: 'available',
      currentVersion: info.currentVersion,
      targetVersion: info.targetVersion,
      releaseNotes: info.releaseNotes,
      releaseUrl: info.releaseUrl,
      canAutoDownload: info.canAutoDownload,
      mandatory: Boolean(info.mandatory),
      progress: initialProgress,
      errorMessage: null,
      restoreFocusKey: info.restoreFocusKey,
    }),
  setDownloading: () =>
    set({
      stage: 'downloading',
      progress: { downloadedBytes: 0, totalBytes: null, percent: 0 },
      errorMessage: null,
    }),
  updateProgress: (progress) => set({ progress }),
  setInstalling: () =>
    set((state) => ({
      stage: 'installing',
      progress: {
        downloadedBytes:
          state.progress.totalBytes ?? state.progress.downloadedBytes,
        totalBytes: state.progress.totalBytes,
        percent: 100,
      },
      errorMessage: null,
    })),
  setInstalled: () =>
    set({
      stage: 'installed',
      errorMessage: null,
    }),
  setError: (errorMessage) =>
    set({
      stage: 'error',
      errorMessage,
    }),
  reset: () =>
    set((state) => ({
      ...initialState,
      checkingCount: state.checkingCount,
      isChecking: state.isChecking,
    })),
}));
