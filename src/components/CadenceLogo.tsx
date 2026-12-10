export function CadenceLogo({ compact = false }: { compact?: boolean }) {
  return (
    <div className="inline-flex items-center gap-3.5 select-none">
      <svg
        width={compact ? 34 : 44}
        height={compact ? 34 : 44}
        viewBox="0 0 44 44"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
      >
        <rect x="2" y="2" width="40" height="40" rx="10" fill="#131722" stroke="rgba(255,255,255,0.16)" strokeWidth="1.5" />
        <rect x="8" y="18" width="5.5" height="15" rx="2" fill="#38BDF8" />
        <rect x="15.5" y="10" width="5.5" height="23" rx="2" fill="#1DB954" />
        <rect x="23" y="14" width="5.5" height="19" rx="2" fill="#F59E0B" />
        <rect x="30.5" y="21" width="5.5" height="12" rx="2" fill="#A78BFA" />
        <line x1="7" y1="35.5" x2="37" y2="35.5" stroke="rgba(244,242,237,0.35)" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
      <div className="flex flex-col leading-none">
        <span
          className={`font-display font-extrabold tracking-tight text-[#f4f2ed] ${
            compact ? 'text-xl' : 'text-4xl sm:text-5xl'
          }`}
        >
          CADENCE
        </span>
      </div>
    </div>
  );
}
