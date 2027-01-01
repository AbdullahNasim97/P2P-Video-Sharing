import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { io } from 'socket.io-client';
import { useSignaling } from './SignalingContext';
import { useRoomData } from './RoomContext';
import { SIGNALING_SERVER } from '../lib/webrtcConfig';
import { REMOTE_DEPS } from '../lib/remoteDeps';
import { RemoteHost, createCode, isStrictNetwork, type LocalSocket } from '../lib/remote';
import { readInternetInvite, saveInternetInvite } from '../lib/storage';

interface InternetContextType {
  /** The invite code people elsewhere can join with; null while the room is only on this network. */
  code: string | null;
  /** At least one meeting point has been reached, so guests can find this room. */
  ready: boolean;
  guests: number;
  /** This network may block direct connections with some guests. */
  strict: boolean;
  open: () => void;
  close: () => void;
}

const InternetContext = createContext<InternetContextType | undefined>(undefined);

/** Lets the host of a room invite people over the internet. Off until the host turns it on. */
export const InternetProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { remoteCode } = useSignaling();
  const { roomState, selfId } = useRoomData();
  const hostedRoom = roomState && !remoteCode && roomState.hostId === selfId ? roomState.id : null;

  // Kept for this tab, so the code still works after the host reloads the page.
  const [invite, setInvite] = useState(readInternetInvite);
  const [state, setState] = useState({ ready: false, guests: 0 });
  const code = hostedRoom && invite?.roomId === hostedRoom ? invite.code : null;

  const change = useCallback((next: { roomId: string; code: string } | null) => {
    saveInternetInvite(next);
    setInvite(next);
  }, []);

  const [strict, setStrict] = useState(false);
  useEffect(() => {
    if (!code) return;
    let active = true;
    isStrictNetwork(REMOTE_DEPS).then((found) => { if (active) setStrict(found); });
    return () => { active = false; };
  }, [code]);

  useEffect(() => {
    if (!code || !hostedRoom) return;
    const host = new RemoteHost({
      code,
      roomId: hostedRoom,
      deps: REMOTE_DEPS,
      connectLocal: () => io(SIGNALING_SERVER, {
        forceNew: true, reconnection: false, auth: { remote: true },
      }) as unknown as LocalSocket,
      onChange: setState,
    });
    return () => {
      host.close();
      setState({ ready: false, guests: 0 });
    };
  }, [code, hostedRoom]);

  const open = useCallback(() => {
    if (hostedRoom) change({ roomId: hostedRoom, code: createCode(REMOTE_DEPS.randomBytes) });
  }, [hostedRoom, change]);
  const close = useCallback(() => change(null), [change]);

  const value = useMemo(() => ({ code, ...state, strict, open, close }), [code, state, strict, open, close]);
  return <InternetContext.Provider value={value}>{children}</InternetContext.Provider>;
};

// eslint-disable-next-line react-refresh/only-export-components
export const useInternet = () => {
  const context = useContext(InternetContext);
  if (!context) throw new Error('useInternet must be used within an InternetProvider');
  return context;
};
