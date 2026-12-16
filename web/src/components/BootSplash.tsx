import React, { useEffect } from 'react';
import { IconEndlink, IconRhine } from './Icons';
import type { ThemeMode } from '../types';

interface BootSplashProps {
  theme: ThemeMode;
  resolvedTheme?: 'terminal' | 'archive' | 'dsh-dark' | 'dsh-light';
  onDone: () => void;
}

export const BootSplash: React.FC<BootSplashProps> = ({ theme, resolvedTheme, onDone }) => {
  const effective = resolvedTheme || (theme === 'system' ? 'dsh-dark' : theme);
  const isArch = effective === 'archive';
  const isOfficialLight = effective === 'dsh-light';
  const isOfficialDark = effective === 'dsh-dark';
  const isOfficial = isOfficialLight || isOfficialDark;

  useEffect(() => {
    const t = window.setTimeout(onDone, 1460);
    return () => window.clearTimeout(t);
  }, [onDone]);

  const bg = isOfficialLight
    ? 'rgba(248, 250, 252, 0.97)'
    : isArch
      ? 'rgba(242, 238, 230, 0.96)'
      : isOfficialDark
        ? 'rgba(14, 17, 23, 0.97)'
        : 'rgba(7, 9, 13, 0.96)';

  const badgeText = isArch ? 'ENDLINK · ARCHIVE' : 'ENDLINK';

  const subText = isOfficial
    ? 'ENDFIELD INDUSTRIES // DSH READY'
    : isArch
      ? 'ENDFIELD ARCHIVE // LINK READY'
      : 'ENDFIELD INDUSTRIES // PRTS LINK READY';

  const isLightSplash = isArch || isOfficialLight;

  return (
    <div
      onClick={onDone}
      className="rhine-splash-root fixed inset-0 z-50 flex flex-col items-center justify-center cursor-pointer select-none"
      style={{
        background: bg,
        backdropFilter: 'blur(18px)',
        WebkitBackdropFilter: 'blur(18px)',
      }}
    >
      {!isOfficial && <div className="prts-stripe-cyan absolute top-0 left-0 right-0" />}
      <div className="rhine-splash-mark flex flex-col items-center gap-3 px-8 text-center">
        <div className="w-16 h-16 rounded-2xl overflow-hidden border g-rule-2 shadow-lg">
          <img
            src={isLightSplash ? './icons/icon-light-512.png?v=4' : './icons/icon-dark-512.png?v=4'}
            alt="ENDLINK"
            className="w-full h-full object-cover"
          />
        </div>
        <div className="flex items-center gap-2 g-cyan">
          {isArch ? <IconRhine className="w-[22px] h-[11px]" /> : <IconEndlink className="w-[18px] h-[18px]" />}
          <span className="prts-inv">{badgeText}</span>
        </div>
        <div
          className="rhine-splash-slit w-48 h-[1.5px]"
          style={{
            background: 'linear-gradient(90deg, transparent, var(--g-cyan), transparent)',
            boxShadow: '0 0 10px var(--g-cyan-glow)',
          }}
        />
        <div className="text-[11px] font-mono tracking-[0.14em] g-ink-3 uppercase">
          {subText}
        </div>
      </div>
      {!isOfficial && <div className="prts-stripe-band absolute bottom-0 left-0 right-0" />}
    </div>
  );
};
