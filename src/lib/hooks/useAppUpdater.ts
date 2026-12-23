import { useEffect } from 'react';
import { isTauriRuntime } from '../../platform/host';
import { settingsStorage } from '../storage';
import { useAppUpdateStore } from '../zustand/appUpdateStore';
import {
  checkAppUpdates,
  checkDesktopMandatoryPolicy,
  getWebosUpdateVersion,
  waitForDesktopMandatoryPolicyCheck,
} from '../updater/appUpdater';
import { checkDesktopOtaUpdates, confirmDesktopOtaBoot } from '../updater/otaUpdater';

export { checkAppUpdates };

export const useAppUpdater = () => {
  useEffect(() => {
    if (!isTauriRuntime() && !getWebosUpdateVersion()) return;
    const isMsStore = import.meta.env?.VITE_IS_MS_STORE === 'true';

    void confirmDesktopOtaBoot().catch(() => {});

    const policyTimer = setTimeout(() => {
      void checkDesktopMandatoryPolicy().catch(() => {});
    }, 1500);

    const updateTimer = !isMsStore
      ? setTimeout(() => {
          void (async () => {
            await waitForDesktopMandatoryPolicyCheck();
            if (settingsStorage.isAutoCheckUpdateEnabled()) {
              await checkAppUpdates(false);
            }
            const state = useAppUpdateStore.getState();
            if (
              settingsStorage.isOtaUpdatesEnabled() &&
              state.stage === 'idle' &&
              !state.mandatory
            ) {
              await checkDesktopOtaUpdates(false);
            }
          })();
        }, 5000)
      : undefined;

    return () => {
      clearTimeout(policyTimer);
      if (updateTimer) clearTimeout(updateTimer);
    };
  }, []);
};
