import type { ComponentType } from 'react';
import * as QRModule from 'react-qr-code';

type QRComponent = ComponentType<{ value: string; size?: number }>;

// The package is CommonJS; depending on the bundler the component is the
// default export or one level deeper.
const first = QRModule.default as unknown as QRComponent & { default?: QRComponent };
const Code: QRComponent = first.default ?? first;

export function QRCode(props: { value: string; size?: number }) {
  return <Code {...props} />;
}
