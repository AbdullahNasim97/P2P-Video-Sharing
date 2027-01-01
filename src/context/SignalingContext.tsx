import React, { createContext, useContext, useEffect, useState, useRef, useCallback, useMemo } from 'react';
import { io, Socket } from 'socket.io-client';
import { SIGNALING_SERVER } from '../lib/webrtcConfig';
import { RemoteSocket, isFinal, type RemoteStatus } from '../lib/remote';
import { REMOTE_DEPS } from '../lib/remoteDeps';
import type { ChatMessage } from '../types';
import { readStoredName, readRemoteToken, readSessionToken, saveRemoteToken, saveName, saveSessionToken } from '../lib/storage';

interface LobbyRoom {
  id: string;
  participantsCount: number;
  isLocked: boolean;
  isBroadcasting: boolean;
}

export interface LobbyUser {
  /** Public id: identifies a person without exposing their connection. */
  id: string;
  name: string;
  inRoom: boolean;
  /** Set only when the room is not password protected. */
  roomId: string | null;
}

interface LobbyState {
  rooms: LobbyRoom[];
  onlineUsers: LobbyUser[];
}

export interface Invitation {
  from: string;
  roomId: string;
  hasPassword: boolean;
}

interface SignalingContextType {
  socket: Socket | null;
  isConnected: boolean;
  /** False until the first room list has arrived. */
  lobbyReady: boolean;
  /** True once this tab has been connected; tells "connecting" from "reconnecting". */
  wasConnected: boolean;
  /** True once the server has issued or resumed this tab's session. */
  sessionReady: boolean;
  /** This person's public id: the same after a reconnect. */
  selfPublicId: string | null;
  lobbyState: LobbyState;
  invitation: Invitation | null;
  lobbyChatMessages: ChatMessage[];
  /** The invite code of the room joined over the internet; null on the local network. */
  remoteCode: string | null;
  remoteStatus: RemoteStatus | null;
  joinRemote: (code: string) => void;
  /** Back to the local network. */
  leaveRemote: () => void;
  setInvitation: (inv: Invitation | null) => void;
  setName: (name: string) => void;
  sendLobbyMessage: (text: string, from?: string) => void;
}

const EMPTY_LOBBY: LobbyState = { rooms: [], onlineUsers: [] };
const SignalingContext = createContext<SignalingContextType | undefined>(undefined);

export const SignalingProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [socket, setSocket] = useState<Socket | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const [lobbyReady, setLobbyReady] = useState(false);
  const [wasConnected, setWasConnected] = useState(false);
  const [sessionReady, setSessionReady] = useState(false);
  const [selfPublicId, setSelfPublicId] = useState<string | null>(null);
  const [lobbyState, setLobbyState] = useState<LobbyState>(EMPTY_LOBBY);
  const [invitation, setInvitation] = useState<Invitation | null>(null);
  const [lobbyChatMessages, setLobbyChatMessages] = useState<ChatMessage[]>([]);
  const [remoteCode, setRemoteCode] = useState<string | null>(null);
  const [remoteStatus, setRemoteStatus] = useState<RemoteStatus | null>(null);
  /** Session on the far computer; the one on this network stays untouched. */
  const remoteToken = useRef('');
  const nameRef = useRef(readStoredName() || 'Anonymous');

  useEffect(() => {
    // A room elsewhere answers through a direct link that behaves like a socket.
    const s = remoteCode
      ? new RemoteSocket(remoteCode, REMOTE_DEPS, (status) => {
        setRemoteStatus(status);
        if (isFinal(status)) setRemoteCode(null);
      }) as unknown as Socket
      : io(SIGNALING_SERVER, {
        reconnectionAttempts: Infinity,
        reconnectionDelay: 1000,
        reconnectionDelayMax: 5000,
      });

    const handleConnect = () => {
      setIsConnected(true);
      setWasConnected(true);
      // The token lets the server put this tab back in its room after a reload or a dropped connection.
      s.emit('set-name', { name: nameRef.current, sessionToken: remoteCode ? remoteToken.current : readSessionToken() });
    };
    const handleDisconnect = () => {
      setIsConnected(false);
      setSessionReady(false);
      // Never show rooms we can no longer see.
      setLobbyState(EMPTY_LOBBY);
      setLobbyReady(false);
    };
    const onSession = ({ token, publicId }: { token: string; publicId: string }) => {
      if (remoteCode) {
        remoteToken.current = token;
        saveRemoteToken(remoteCode, token);
        s.emit('join-room', {}); // the invite leads to one room
      } else saveSessionToken(token);
      setSelfPublicId(publicId);
      setSessionReady(true);
    };
    const onLobbyState = (state: LobbyState) => {
      setLobbyState(state);
      setLobbyReady(true);
    };
    const onLobbyChatHistory = (history: ChatMessage[]) => {
      setLobbyChatMessages(history.slice(-200));
    };
    const onLobbyChatMessage = (data: ChatMessage) => {
      setLobbyChatMessages((prev) => [...prev.slice(-199), data]);
    };

    s.on('connect', handleConnect);
    s.on('disconnect', handleDisconnect);
    s.on('session', onSession);
    s.on('lobby-state', onLobbyState);
    s.on('invite-received', setInvitation);
    s.on('lobby-chat-history', onLobbyChatHistory);
    s.on('lobby-chat-message', onLobbyChatMessage);
    if (remoteCode) for (const event of ['room-closed', 'kicked', 'banned']) s.on(event, () => setRemoteCode(null));
    setSocket(s);

    return () => {
      s.removeAllListeners();
      s.disconnect();
      setSocket(null);
      setIsConnected(false);
      setSessionReady(false);
      setLobbyReady(false);
    };
  }, [remoteCode]);

  const joinRemote = useCallback((code: string) => {
    remoteToken.current = readRemoteToken(code);
    setRemoteStatus('finding');
    setRemoteCode(code);
  }, []);
  const leaveRemote = useCallback(() => {
    setRemoteStatus(null);
    setRemoteCode(null);
  }, []);

  const setName = useCallback((name: string) => {
    const clean = name.trim() || 'Anonymous';
    nameRef.current = clean;
    saveName(clean);
    socket?.emit('set-name', { name: clean, sessionToken: remoteCode ? remoteToken.current : readSessionToken() });
  }, [socket, remoteCode]);

  // The server always uses the session's own name as the sender.
  const sendLobbyMessage = useCallback((text: string) => {
    socket?.emit('lobby-chat-message', { text });
  }, [socket]);

  const value = useMemo(() => ({
    socket,
    isConnected,
    lobbyReady,
    wasConnected,
    sessionReady,
    selfPublicId,
    lobbyState,
    invitation,
    lobbyChatMessages: lobbyChatMessages.map((m) => ({ ...m, isSelf: !!selfPublicId && m.senderId === selfPublicId })),
    remoteCode,
    remoteStatus,
    joinRemote,
    leaveRemote,
    setInvitation,
    setName,
    sendLobbyMessage,
  }), [remoteCode, remoteStatus, joinRemote, leaveRemote, socket, isConnected, lobbyReady, wasConnected, sessionReady, selfPublicId, lobbyState, invitation, lobbyChatMessages, setName, sendLobbyMessage]);

  return <SignalingContext.Provider value={value}>{children}</SignalingContext.Provider>;
};

// eslint-disable-next-line react-refresh/only-export-components
export const useSignaling = () => {
  const context = useContext(SignalingContext);
  if (!context) throw new Error('useSignaling must be used within a SignalingProvider');
  return context;
};
