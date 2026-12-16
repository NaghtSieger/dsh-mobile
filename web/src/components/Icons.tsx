import React from 'react';

interface IconProps {
  className?: string;
}

function ic(base: string, extra?: string): string {
  if (!extra) return base;
  return /\b[wh]-(?:\[|\d)/.test(extra) ? extra : `${base} ${extra}`;
}

export const IconEndlink: React.FC<IconProps> = ({ className }) => (
  <span className={`inline-block overflow-hidden rounded-[4px] ${ic('w-[20px] h-[20px] shrink-0', className)}`}>
    <img
      src="./icons/icon-dark-192.png?v=4"
      alt="ENDLINK"
      className="endlink-logo-dark w-full h-full object-cover"
      draggable={false}
    />
    <img
      src="./icons/icon-light-192.png?v=4"
      alt="ENDLINK"
      className="endlink-logo-light w-full h-full object-cover"
      draggable={false}
    />
  </span>
);

/** Backward-compat alias kept so existing imports across the repo never break. */
export const IconAgy = IconEndlink;

export const IconRhine: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 28 14" className={ic('w-[19px] h-[10px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="square" strokeLinejoin="miter">
    <path d="M7.5 3.2C4.6 3.2 2.5 4.9 2.5 7s2.1 3.8 5 3.8c3.6 0 5.4-7.6 9-7.6 2.9 0 5 1.7 5 3.8s-2.1 3.8-5 3.8c-3.6 0-5.4-7.6-9-7.6z" />
  </svg>
);

export const IconSearch: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 20 20" className={ic('w-[16px] h-[16px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round">
    <circle cx="9" cy="9" r="5.4" />
    <path d="M13.4 13.4L16.8 16.8" />
  </svg>
);

export const IconQr: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 20 20" className={ic('w-[15.5px] h-[15.5px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="square">
    <path d="M3 7V3h4M13 3h4v4M17 13v4h-4M7 17H3v-4" />
    <rect x="6.5" y="6.5" width="2.4" height="2.4" fill="currentColor" stroke="none" />
    <rect x="11.1" y="6.5" width="2.4" height="2.4" fill="currentColor" stroke="none" />
    <rect x="6.5" y="11.1" width="2.4" height="2.4" fill="currentColor" stroke="none" />
    <path d="M11.2 11.6h2.3v2" />
  </svg>
);

export const IconSettings: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 20 20" className={ic('w-[16px] h-[16px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
    <path d="M8.5 2.7h3l.5 2.1a5.4 5.4 0 0 1 1.5.8l2-.8 1.5 2.6-1.6 1.4c.1.4.1.8.1 1.2s0 .8-.1 1.2l1.6 1.4-1.5 2.6-2-.8a5.4 5.4 0 0 1-1.5.8l-.5 2.1h-3l-.5-2.1a5.4 5.4 0 0 1-1.5-.8l-2 .8L3 12.6l1.6-1.4a5.4 5.4 0 0 1 0-2.4L3 7.4l1.5-2.6 2 .8a5.4 5.4 0 0 1 1.5-.8l.5-2.1z" />
    <circle cx="10" cy="10" r="2.2" />
  </svg>
);

export const IconChevRight: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[12px] h-[12px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d="M6 3.8L10.2 8 6 12.2" />
  </svg>
);

export const IconChevDown: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[11px] h-[11px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3.8 6L8 10.2 12.2 6" />
  </svg>
);

export const IconPlus: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13.5px] h-[13.5px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round">
    <path d="M8 3.2v9.6M3.2 8h9.6" />
  </svg>
);

export const IconBack: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 20 20" className={ic('w-[17px] h-[17px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12.2 4.8L7 10l5.2 5.2" />
  </svg>
);

export const IconSidebar: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 20 20" className={ic('w-[16.5px] h-[16.5px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="square" strokeLinejoin="miter">
    <rect x="3" y="3.5" width="14" height="13" />
    <path d="M8 3.5v13" />
  </svg>
);

export const IconClose: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[14px] h-[14px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
    <path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" />
  </svg>
);

export const IconRestart: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13px] h-[13px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round">
    <path d="M12.8 8a4.8 4.8 0 1 1-1.2-3.2M12.8 2.8v2.6h-2.6" />
  </svg>
);

export const IconFolder: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13px] h-[13px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
    <path d="M2 4.3h4.1l1.3 1.4H14v6.7H2z" />
  </svg>
);

export const IconSend: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 18 18" className={ic('w-[14px] h-[14px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
    <path d="M9 13.8V4.2M4.8 8.4L9 4.2l4.2 4.2" />
  </svg>
);

export const IconStop: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13px] h-[13px] shrink-0', className)} fill="currentColor">
    <rect x="4" y="4" width="8" height="8" rx="0.5" />
  </svg>
);

export const IconSlash: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[14px] h-[14px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
    <path d="M10.4 3.2L5.6 12.8" />
  </svg>
);

export const IconFile: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13px] h-[13px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
    <path d="M4 2.5h5.2L12 5.3v8.2H4z" />
    <path d="M9 2.5v3h3" />
  </svg>
);

export const IconTerm: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[12px] h-[12px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3.2 4.8L6.5 8 3.2 11.2M8 11.2h4.8" />
  </svg>
);

export const IconSpark: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[12px] h-[12px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round">
    <circle cx="8" cy="8" r="2.1" />
    <path d="M8 2.6v1.8M8 11.6v1.8M2.6 8h1.8M11.6 8h1.8" />
  </svg>
);

export const IconCopy: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[12px] h-[12px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
    <rect x="5.5" y="5.5" width="7.5" height="7.5" rx="0.5" />
    <path d="M10.5 5.5V3.5a.5.5 0 0 0-.5-.5H3.5a.5.5 0 0 0-.5.5V10a.5.5 0 0 0 .5.5h2" />
  </svg>
);

export const IconImage: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 20 20" className={ic('w-[15px] h-[15px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
    <rect x="3" y="4" width="14" height="12" rx="1" />
    <circle cx="7.2" cy="8.2" r="1.2" fill="currentColor" stroke="none" />
    <path d="M3.5 13.8l3.8-3.4 2.8 2.5 2.4-2.1 4 3.2" />
  </svg>
);

export const IconGit: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[15px] h-[15px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="4.5" cy="3.5" r="1.5" />
    <circle cx="4.5" cy="12.5" r="1.5" />
    <circle cx="11.5" cy="5.5" r="1.5" />
    <path d="M4.5 5v6M11.5 7c0 2.5-2.5 3-7 3.5" />
  </svg>
);

export const IconFork: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13px] h-[13px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="4.5" cy="3.5" r="1.4" />
    <circle cx="11.5" cy="3.5" r="1.4" />
    <circle cx="8" cy="12.5" r="1.4" />
    <path d="M4.5 4.9v1.6c0 1.4 1.2 2 3.5 2s3.5-.6 3.5-2V4.9M8 8.5v2.6" />
  </svg>
);

export const IconThemeSun: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 20 20" className={ic('w-[15.5px] h-[15.5px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
    <circle cx="10" cy="10" r="3.4" fill="currentColor" fillOpacity="0.22" />
    <path d="M10 2.4v2M10 15.6v2M2.4 10h2M15.6 10h2M4.6 4.6l1.4 1.4M14 14l1.4 1.4M15.4 4.6L14 6M6 14l-1.4 1.4" />
  </svg>
);

export const IconThemeMoon: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 20 20" className={ic('w-[15.5px] h-[15.5px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path
      d="M15.8 12.1A5.8 5.8 0 0 1 7.9 4.2a6.2 6.2 0 1 0 7.9 7.9z"
      fill="currentColor"
      fillOpacity="0.2"
    />
    <path d="M14.2 4.2v2M13.2 5.2h2" strokeWidth="1.35" />
  </svg>
);

export const IconTrash: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13px] h-[13px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5" />
  </svg>
);

export const IconCheck: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13px] h-[13px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3.2 8.2l3.1 3.1 6.5-6.6" />
  </svg>
);

export const IconArrowDown: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13px] h-[13px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d="M8 3.2v9.6M4.2 9l3.8 3.8L11.8 9" />
  </svg>
);

export const IconCpu: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13px] h-[13px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
    <rect x="4" y="4" width="8" height="8" />
    <path d="M6.5 1.8v2.2M9.5 1.8v2.2M6.5 12v2.2M9.5 12v2.2M1.8 6.5h2.2M1.8 9.5h2.2M12 6.5h2.2M12 9.5h2.2" />
  </svg>
);

export const IconPin: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13px] h-[13px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
    <path d="M5.5 2.5h5l-.8 4.2 2.3 2v1.3H8.6v3.5L8 14.5l-.6-1V10H4V8.7l2.3-2-.8-4.2z" />
  </svg>
);

export const IconStar: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13px] h-[13px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
    <path d="M8 2.2l1.8 3.6 4 .6-2.9 2.8.7 4L8 11.3 4.4 13.2l.7-4-2.9-2.8 4-.6L8 2.2z" />
  </svg>
);

export const IconPlugins: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[14px] h-[14px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
    <rect x="2.2" y="2.2" width="4.6" height="4.6" rx="1" />
    <rect x="9.2" y="2.2" width="4.6" height="4.6" rx="1" />
    <rect x="2.2" y="9.2" width="4.6" height="4.6" rx="1" />
    <path d="M11.5 9.2v4.6M9.2 11.5h4.6" strokeLinecap="round" />
  </svg>
);

export const IconMic: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[14px] h-[14px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
    <rect x="5.8" y="2" width="4.4" height="7.2" rx="2.2" />
    <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.2M5.8 14.2h4.4" />
  </svg>
);

export const IconAt: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[14px] h-[14px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="8" cy="8" r="2.6" />
    <path d="M10.6 8v.9a1.8 1.8 0 0 0 3.4-.9A6 6 0 1 0 11.4 13" />
  </svg>
);

export const IconMore: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[15px] h-[15px] shrink-0', className)} fill="currentColor">
    <circle cx="3.2" cy="8" r="1.25" />
    <circle cx="8" cy="8" r="1.25" />
    <circle cx="12.8" cy="8" r="1.25" />
  </svg>
);

export const IconArchive: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13px] h-[13px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <rect x="2" y="2.5" width="12" height="3" rx="0.5" />
    <path d="M3 5.5v7.5h10V5.5M6.5 8.5h3" />
  </svg>
);

export const IconHome: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[15px] h-[15px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
    <path d="M2.5 7.4L8 2.6l5.5 4.8" />
    <path d="M4.2 6.5V13.5h7.6V6.5" />
  </svg>
);

export const IconBell: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[15px] h-[15px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="M4.2 6.5a3.8 3.8 0 0 1 7.6 0c0 3 1.2 4.2 1.7 4.7H2.5c.5-.5 1.7-1.7 1.7-4.7z" />
    <path d="M6.6 12.8a1.4 1.4 0 0 0 2.8 0" />
  </svg>
);

export const IconCommand: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[14px] h-[14px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="M5.5 5.5v5h5v-5h-5zM5.5 5.5H4a1.5 1.5 0 1 1 1.5-1.5v1.5zM10.5 5.5H12A1.5 1.5 0 1 0 10.5 4v1.5zM5.5 10.5H4A1.5 1.5 0 1 0 5.5 12v-1.5zM10.5 10.5H12a1.5 1.5 0 1 1-1.5 1.5v-1.5z" />
  </svg>
);

export const IconGlobe: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[14px] h-[14px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.4">
    <circle cx="8" cy="8" r="5.5" />
    <ellipse cx="8" cy="8" rx="2.4" ry="5.5" />
    <path d="M2.6 8h10.8" />
  </svg>
);

export const IconPaperclip: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[14px] h-[14px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
    <path d="M11.8 5.2l-5.2 5.2a2 2 0 0 1-2.8-2.8l5.6-5.6a3.1 3.1 0 0 1 4.4 4.4L7.8 12.4a4.2 4.2 0 0 1-5.9-5.9l4.8-4.8" />
  </svg>
);

export const IconPlay: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13px] h-[13px] shrink-0', className)} fill="currentColor">
    <polygon points="4.5,3 13,8 4.5,13" />
  </svg>
);

export const IconEdit: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13px] h-[13px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="M10.8 2.8l2.4 2.4-7.6 7.6H3.2v-2.4l7.6-7.6z" />
  </svg>
);

export const IconUndo: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13px] h-[13px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
    <path d="M4.2 6.2H10a3.5 3.5 0 1 1 0 7H6.5" />
    <path d="M6.2 3.8L3.6 6.2l2.6 2.4" />
  </svg>
);

export const IconThumbUp: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13px] h-[13px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
    <path d="M5.5 7.2V13H3V7.2h2.5zM5.5 7.2L8 2.8a1.2 1.2 0 0 1 2.2.8L9.6 6.2h3.1a1.2 1.2 0 0 1 1.2 1.4l-.8 4.4a1.2 1.2 0 0 1-1.2 1H5.5" />
  </svg>
);

export const IconThumbDown: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13px] h-[13px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round">
    <path d="M5.5 8.8V3H3v5.8h2.5zM5.5 8.8L8 13.2a1.2 1.2 0 0 0 2.2-.8l-.6-2.6h3.1a1.2 1.2 0 0 0 1.2-1.4L13.1 4a1.2 1.2 0 0 0-1.2-1H5.5" />
  </svg>
);

export const IconMessage: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13.5px] h-[13.5px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="M2.5 3.5h11v7.5H6.8L3.8 13.5V11H2.5z" />
  </svg>
);

export const IconClock: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13.5px] h-[13.5px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="8" cy="8" r="5.5" />
    <path d="M8 4.8V8l2.2 1.4" />
  </svg>
);

export const IconVolume: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13.5px] h-[13.5px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 6.2h2.6L9.2 3.4v9.2L5.6 9.8H3z" />
    <path d="M11.5 5.8a3 3 0 0 1 0 4.4M13.2 4.2a5.4 5.4 0 0 1 0 7.6" />
  </svg>
);

export const IconLayers: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[14px] h-[14px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <polygon points="8,2.2 14,5.5 8,8.8 2,5.5" />
    <path d="M2 8.5l6 3.3 6-3.3M2 11.3l6 3.2 6-3.2" />
  </svg>
);

export const IconDownload: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13.5px] h-[13.5px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
    <path d="M8 2.5v7.5M5 7.4L8 10.4l3-3M3 13h10" />
  </svg>
);

export const IconList: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[14px] h-[14px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round">
    <path d="M3 4.2h10M3 8h10M3 11.8h6.5" />
  </svg>
);

export const IconSplit: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[14px] h-[14px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
    <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1" />
    <path d="M8 2.8v10.4" />
  </svg>
);

export const IconShield: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[14px] h-[14px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="M8 2L3 4.2v3.9c0 3.2 2.1 5.4 5 6.4 2.9-1 5-3.2 5-6.4V4.2L8 2z" />
    <path d="M6 8.1l1.4 1.4L10.3 6.6" />
  </svg>
);

export const IconKey: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13.5px] h-[13.5px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="5.5" cy="8.5" r="2.8" />
    <path d="M7.6 6.8L13.2 3.2M11.2 4.5l1.4 1.6M12.8 3.5l1.2 1.5" />
  </svg>
);

export const IconExternal: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13px] h-[13px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
    <path d="M9.5 2.8h3.7v3.7M13 3L7.5 8.5M12.2 9.2v3.6H3.2V3.8h3.6" />
  </svg>
);

export const IconLink: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13.5px] h-[13.5px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
    <path d="M6.8 9.2a2.8 2.8 0 0 0 4 0l2-2a2.8 2.8 0 0 0-4-4l-1.1 1.1" />
    <path d="M9.2 6.8a2.8 2.8 0 0 0-4 0l-2 2a2.8 2.8 0 0 0 4 4l1.1-1.1" />
  </svg>
);

export const IconAlert: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[14px] h-[14px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
    <path d="M8 2.4L1.8 13.2h12.4L8 2.4z" />
    <path d="M8 6.4v3.2M8 11.4h.01" />
  </svg>
);

export const IconUser: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13.5px] h-[13.5px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="8" cy="5.2" r="2.5" />
    <path d="M3.2 13.4c.7-2.2 2.5-3.4 4.8-3.4s4.1 1.2 4.8 3.4" />
  </svg>
);

export const IconFilter: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13.5px] h-[13.5px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
    <path d="M2.2 3.2h11.6L9.4 8.3v4.3l-2.8 1.2V8.3L2.2 3.2z" />
  </svg>
);

export const IconWifiOff: React.FC<IconProps> = ({ className }) => (
  <svg viewBox="0 0 16 16" className={ic('w-[13.5px] h-[13.5px] shrink-0', className)} fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
    <path d="M2 2l12 12M1.8 5.8a9.2 9.2 0 0 1 3.2-1.8M7.8 3.6c2.4 0 4.6.8 6.4 2.2M4.4 8.5a5.8 5.8 0 0 1 2.2-1.2M10.2 7.6c.5.3 1 .6 1.4.9M8 12.2h.01" />
  </svg>
);
