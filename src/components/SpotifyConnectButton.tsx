import { useEffect, useRef, useState } from 'react';
import { isTrustedOAuthOrigin } from '../lib/oauthOrigin';

interface SpotifyConnectButtonProps {
  configured: boolean;
  onConnected: () => void;
  onShowSetup: () => void;
}

export function SpotifyConnectButton({
  configured,
  onConnected,
  onShowSetup,
}: SpotifyConnectButtonProps) {
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const popupRef = useRef<Window | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  const stopPolling = () => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (!isTrustedOAuthOrigin(event.origin)) return;
      if (!popupRef.current || event.source !== popupRef.current) return;

      if (event.data?.type === 'OAUTH_AUTH_SUCCESS') {
        stopPolling();
        popupRef.current = null;
        setConnecting(false);
        setError(null);
        onConnected();
      } else if (event.data?.type === 'OAUTH_AUTH_ERROR') {
        stopPolling();
        popupRef.current = null;
        setConnecting(false);
        setError(typeof event.data.error === 'string' ? event.data.error : 'Spotify sign-in failed');
      }
    };

    window.addEventListener('message', handleMessage);
    return () => {
      window.removeEventListener('message', handleMessage);
      stopPolling();
    };
  }, [onConnected]);

  const handleConnect = async () => {
    if (!configured) {
      onShowSetup();
      return;
    }

    setError(null);
    setConnecting(true);

    try {
      const response = await fetch('/api/auth/url', { credentials: 'include' });
      const data = (await response.json()) as { url?: string; error?: string; message?: string };

      if (!response.ok || !data.url) {
        setConnecting(false);
        if (data.error === 'SPOTIFY_NOT_CONFIGURED') {
          onShowSetup();
          return;
        }
        setError(data.message || 'Unable to start Spotify authorization.');
        return;
      }

      const popup = window.open(data.url, 'spotify_oauth_popup', 'width=560,height=720');
      if (!popup) {
        setConnecting(false);
        setError('Popups were blocked. Allow popups for this site and try again.');
        return;
      }

      popupRef.current = popup;
      stopPolling();
      pollTimerRef.current = window.setInterval(async () => {
        if (!popup.closed) return;
        stopPolling();
        popupRef.current = null;
        setConnecting(false);

        try {
          const statusRes = await fetch('/api/auth/status', { credentials: 'include' });
          if (statusRes.ok) {
            const status = (await statusRes.json()) as { connected?: boolean };
            if (status.connected) onConnected();
          }
        } catch {
          // Ignore transient status error on manual close
        }
      }, 500);
    } catch (err) {
      setConnecting(false);
      setError(err instanceof Error ? err.message : 'Spotify connection error');
    }
  };

  return (
    <div className="flex flex-col items-end gap-1.5">
      <button
        type="button"
        onClick={handleConnect}
        disabled={connecting}
        className="inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold rounded-lg bg-[#1DB954] text-[#08120c] hover:bg-[#1ed760] active:scale-[0.98] transition-all duration-150 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1DB954]"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm4.58 14.42c-.18.29-.56.38-.85.2-2.34-1.43-5.28-1.75-8.75-.96-.33.08-.66-.13-.74-.46-.08-.33.13-.66.46-.74 3.8-.87 7.05-.5 9.68 1.11.29.18.38.56.2.85zm1.22-2.72c-.23.36-.71.48-1.07.25-2.67-1.64-6.74-2.12-9.9-1.16-.41.12-.84-.1-.96-.51-.12-.41.1-.84.51-.96 3.61-1.1 8.1-.56 11.17 1.32.36.22.48.7.25 1.06zm.11-2.83c-3.2-1.9-8.48-2.08-11.54-1.15-.49.15-1.01-.13-1.16-.62-.15-.49.13-1.01.62-1.16 3.51-1.07 9.34-.86 13.02 1.33.44.26.59.83.33 1.27-.26.44-.83.59-1.27.33z" />
        </svg>
        <span>{connecting ? 'Connecting...' : 'Connect Spotify'}</span>
      </button>
      {error && (
        <p role="alert" className="text-xs text-rose-400 text-right max-w-xs">
          {error}
        </p>
      )}
    </div>
  );
}
