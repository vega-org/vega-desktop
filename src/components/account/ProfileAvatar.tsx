import React from 'react';
import { renderDiceBearDataUri } from '../../lib/account/iconPresets';
import { DEFAULT_PRESET_ICON_ID, type ProfileIconDisplay } from '../../lib/account/types';

interface ProfileAvatarProps {
  icon?: ProfileIconDisplay | null;
  presetId?: string | null;
  size?: number;
  className?: string;
  alt?: string;
}

export const ProfileAvatar: React.FC<ProfileAvatarProps> = React.memo(
  ({ icon, presetId, size = 40, className = '', alt = 'Profile avatar' }) => {
    const [remoteFailed, setRemoteFailed] = React.useState(false);

    const remoteUrl =
      icon?.iconType === 'url'
        ? icon.url
        : icon?.iconType === 'gravatar'
          ? icon.gravatarUrl
          : null;

    React.useEffect(() => {
      setRemoteFailed(false);
    }, [remoteUrl]);

    const resolvedPreset =
      presetId ||
      icon?.presetId ||
      icon?.fallbackPresetId ||
      DEFAULT_PRESET_ICON_ID;

    const src = React.useMemo(() => {
      if (remoteUrl && !remoteFailed) {
        return remoteUrl;
      }
      return renderDiceBearDataUri(resolvedPreset);
    }, [remoteUrl, remoteFailed, resolvedPreset]);

    return (
      <img
        src={src}
        alt={alt}
        width={size}
        height={size}
        referrerPolicy="no-referrer"
        onError={() => {
          if (remoteUrl && !remoteFailed) {
            setRemoteFailed(true);
          }
        }}
        className={`vega-account-avatar ${className}`.trim()}
        style={{
          width: size,
          height: size,
          borderRadius: '9999px',
          objectFit: 'cover',
          display: 'block',
          flexShrink: 0,
        }}
      />
    );
  },
);

ProfileAvatar.displayName = 'ProfileAvatar';
