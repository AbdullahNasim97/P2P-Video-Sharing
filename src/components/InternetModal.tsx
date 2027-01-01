import { useState } from 'react';
import { AlertTriangle, Globe, Copy, Check, RefreshCw } from 'lucide-react';
import { useInternet } from '../context/InternetContext';
import { copyText } from '../utils/clipboard';
import { Dialog } from './Dialog';
import { QRCode } from './QRCode';

/** Turns the internet invite on and off, and shows the code to send. */
export function InternetModal({ onClose }: { onClose: () => void }) {
  const { code, ready, guests, strict, open, close } = useInternet();
  const [copied, setCopied] = useState(false);

  if (!code) {
    return (
      <Dialog
        title="Invite over the internet"
        icon={<Globe size={18} aria-hidden="true" />}
        onClose={onClose}
        footer={<button type="button" className="btn btn-primary" onClick={open}>Create Invite Code</button>}
      >
        <p className="dialog-text">Lets people in other places join this room from their own Nearcast app. Picture, voice and chat go directly between you and them, encrypted.</p>
        <ul className="dialog-list">
          <li>Anyone with the code can join. If the room has a password, they need that too.</li>
          <li>People in the room can see each other's internet address, as with any direct call.</li>
          <li>Some networks block direct connections, mostly mobile data and offices.</li>
        </ul>
      </Dialog>
    );
  }

  const copy = async () => {
    if (!(await copyText(code))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <Dialog
      title="Invite over the internet"
      icon={<Globe size={18} aria-hidden="true" />}
      onClose={onClose}
      footer={(
        <>
          <button type="button" className="btn" onClick={open} title="The old code stops working and internet guests are disconnected">
            <RefreshCw size={14} /><span>New Code</span>
          </button>
          <button type="button" className="btn btn-danger" onClick={close}>Turn Off</button>
        </>
      )}
    >
      <div className="qr-body">
        <p className="dialog-text">Send this code. They type it in Nearcast under <strong>Join a Room</strong>, or scan it with the phone app.</p>
        <div className="qr-frame"><QRCode value={code} size={160} /></div>
        <div className="qr-link">
          <input readOnly type="text" className="text-input invite-code" value={code} aria-label="Invite code" onClick={(e) => e.currentTarget.select()} />
          <button type="button" className="btn btn-primary" onClick={copy} aria-label="Copy invite code">
            {copied ? <Check size={16} /> : <Copy size={16} />}
          </button>
        </div>
        {strict && (
          <div className="warning-card help-callout">
            <AlertTriangle size={15} className="help-callout-icon" />
            <span>Your internet provider limits direct connections, so some guests may not get through. Another network often helps.</span>
          </div>
        )}
        <p className="dialog-note" role="status">
          {!ready ? 'Going online…' : guests === 0 ? 'Ready. Keep Nearcast open.' : `${guests} ${guests === 1 ? 'guest' : 'guests'} connected over the internet.`}
        </p>
      </div>
    </Dialog>
  );
}
