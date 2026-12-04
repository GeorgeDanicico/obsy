/** The Obsy mark: a lens with an offset pupil. Inherits its colour from `currentColor`. */
export function LogoMark({ size = 24 }: { size?: number }) {
  return <svg aria-hidden="true" className="logo-mark" fill="none" height={size} viewBox="0 0 32 32" width={size}>
    <circle cx="16" cy="16" r="10" stroke="currentColor" strokeWidth="3.2" />
    <circle cx="19.5" cy="12.5" fill="currentColor" r="3.4" />
  </svg>;
}

export function Logo() {
  return <span className="logo"><LogoMark /><span>obsy</span></span>;
}
