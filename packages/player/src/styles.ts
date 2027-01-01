import type { CSSProperties } from 'vue';

// ponytail: rolldown removed CSS bundling, so styles are inlined for zero-CSS-deps
// parity with the React sibling. Module scope: shared across every instance and
// the one keyframe is injected once per module load.
let keyframeInjected = false;

export function ensureKeyframe(): void {
  if (keyframeInjected || typeof document === 'undefined') return;
  keyframeInjected = true;
  const el = document.createElement('style');
  el.textContent = '@keyframes mpegts-spin { to { transform: rotate(360deg) } }';
  document.head.appendChild(el);
}

export const containerStyle: CSSProperties = {
  position: 'relative',
  width: '100%',
  height: '100%',
  backgroundColor: '#000',
  overflow: 'hidden',
};
const overlayBase: CSSProperties = {
  position: 'absolute',
  inset: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
};
export const noSignalOverlay: CSSProperties = { ...overlayBase, flexDirection: 'column', backgroundColor: 'rgb(17 24 39 / 0.9)' };
export const maskOverlay: CSSProperties = { ...overlayBase, backgroundColor: 'rgb(0 0 0 / 0.6)' };
export const connectingInner: CSSProperties = { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.75rem' };
export const errorInner: CSSProperties = { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.5rem' };
export const spinnerStyle: CSSProperties = {
  width: '2rem',
  height: '2rem',
  borderRadius: '9999px',
  border: '2px solid #3b82f6',
  borderTopColor: 'transparent',
  animation: 'mpegts-spin 1s linear infinite',
};
export const noSignalTextStyle: CSSProperties = { fontSize: '0.875rem', fontWeight: 500, color: '#9ca3af', letterSpacing: '0.05em', textTransform: 'uppercase' };
export const connectingTextStyle: CSSProperties = { fontSize: '0.875rem', color: '#d1d5db' };
export const errorTextStyle: CSSProperties = { fontSize: '0.875rem', color: '#f87171' };
