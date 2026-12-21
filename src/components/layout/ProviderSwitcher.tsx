import React, { useState, useRef, useEffect } from 'react';
import { LuBlocks as Blocks, LuChevronDown as ChevronDown, LuCheck as Check } from 'react-icons/lu';
import useContentStore from '../../lib/zustand/contentStore';
import { settingsStorage } from '../../lib/storage/SettingsStorage';
import { canBrowseProviderOnHome } from '../../lib/providers/providerSources';
import { FocusableButton } from './FocusableButton';
import './ProviderSwitcher.css';

export const ProviderSwitcher: React.FC = () => {
  const { installedProviders, provider: activeProvider, setProvider } = useContentStore();
  const [isOpen, setIsOpen] = useState(false);
  const [hideAdult, setHideAdult] = useState(() => settingsStorage.hideAdultProviders());
  const dropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const update = () => setHideAdult(settingsStorage.hideAdultProviders());
    window.addEventListener('vega-adult-providers-change', update);
    return () => window.removeEventListener('vega-adult-providers-change', update);
  }, []);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const visibleProviders = installedProviders.filter(provider =>
    (!hideAdult || provider.adult !== true) && canBrowseProviderOnHome(provider),
  );

  if (!visibleProviders || visibleProviders.length === 0) {
    return null;
  }

  const handleSelect = (provider: any) => {
    setProvider(provider);
    setIsOpen(false);
  };

  return (
    <div className="provider-switcher-container" ref={dropdownRef}>
      <FocusableButton
        className="provider-switcher-button glass-overlay"
        onClick={() => setIsOpen(!isOpen)}
      >
        <Blocks size={18} />
        <span className="label-md truncate">
          {hideAdult && activeProvider?.adult
            ? 'Select Provider'
            : activeProvider?.display_name || 'Select Provider'}
        </span>
        <ChevronDown size={18} className={`chevron ${isOpen ? 'open' : ''}`} />
      </FocusableButton>

      {isOpen && (
        <div className="provider-dropdown glass-overlay">
          {visibleProviders.map(provider => {
            const isSelected =
              activeProvider?.value === provider.value &&
              (!activeProvider?.source?.author ||
                !provider.source?.author ||
                activeProvider.source.author === provider.source.author);
            return (
              <FocusableButton
                key={`${provider.source?.author}:${provider.value}`}
                className={`provider-option ${isSelected ? 'active' : ''}`}
                onClick={() => handleSelect(provider)}
              >
                <div className="provider-option-info">
                  {provider.icon ? (
                    <img src={provider.icon} alt="" className="provider-icon-small" />
                  ) : (
                    <Blocks size={16} />
                  )}
                  <span className="label-md truncate">{provider.display_name}</span>
                </div>
                {isSelected && (
                  <Check size={16} className="text-primary" />
                )}
              </FocusableButton>
            );
          })}
        </div>
      )}
    </div>
  );
};
