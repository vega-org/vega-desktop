import { useEffect } from 'react';
import { isTauriRuntime } from '../../platform/host';
import { settingsStorage } from '../storage';
import { checkAppUpdates, checkDesktopMandatoryPolicy, getWebosUpdateVersion } from '../updater/appUpdater';

export { checkAppUpdates };

export const useAppUpdater = () => {
  useEffect(() => {
    if (!isTauriRuntime() && !getWebosUpdateVersion()) return;
    const isMsStore = import.meta.env?.VITE_IS_MS_STORE === 'true';
    const policyTimer = setTimeout(() => {
      void checkDesktopMandatoryPolicy().catch(() => {});
    }, 1500);
    const updateTimer = !isMsStore && settingsStorage.isAutoCheckUpdateEnabled()
      ? setTimeout(() => {
          void checkAppUpdates(false);
        }, 5000)
      : undefined;

    return () => {
      clearTimeout(policyTimer);
      if (updateTimer) clearTimeout(updateTimer);
    };
  }, []);
};
