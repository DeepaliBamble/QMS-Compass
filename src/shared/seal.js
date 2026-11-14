// In-page seal: first script in every module. Removes browser APIs that can open
// connections CSP does not fully govern (WebRTC) or that the tools never need.
// This is the innermost layer only; the main process and the OS sandbox do the real blocking.
(() => {
  'use strict';
  const remove = (target, name) => {
    try {
      if (name in target) Object.defineProperty(target, name, { value: undefined, writable: false, configurable: false });
    } catch { /* already non-configurable */ }
  };
  for (const name of [
    'RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCRtpSender', 'RTCRtpReceiver',
    'WebSocket', 'WebSocketStream', 'WebTransport', 'EventSource',
  ]) remove(window, name);
  remove(Navigator.prototype, 'sendBeacon');
  remove(Navigator.prototype, 'serviceWorker');
})();
