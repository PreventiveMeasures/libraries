// Opens React Native DevTools as `j` does, unless DevTools are already connected to the device (one left open
// across a relaunch, which dev-middleware reconnects).

import { attempt } from './fingerprint.js'

// What dev-middleware's /open-debugger can debug: a page that reloads in place (the modern runtime),
// else one whose title names React, from which dev-middleware's Device makes its own page.
const debuggable = (page) => page?.capabilities?.nativePageReloads === true || (typeof page?.title === 'string' && page.title.includes('React'))

// Null where the URL names none: dev-middleware numbers it then.
const deviceOf = (request) => URL.parse(request.url, 'http://localhost')?.searchParams.get('device') || null

// For each `ws` socket of dev-middleware's /inspector/device and /inspector/debug. open(null) is for the app
// that connected last.
export function createDevToolsOpener(open) {
  const debuggers = []
  return {
    debuggerConnected(ws, request) {
      const device = deviceOf(request)
      debuggers.push(device)
      // The connection's own close: dev-middleware removes the listeners of a `ws` socket it keeps as the device connects anew.
      request.socket.once('close', () => debuggers.splice(debuggers.indexOf(device), 1))
    },
    deviceConnected(socket, request) {
      const device = deviceOf(request)
      const listener = (data) => {
        const message = attempt(() => JSON.parse(String(data)))
        if (message?.event !== 'getPages' || !Array.isArray(message.payload) || !message.payload.some(debuggable)) return
        socket.off('message', listener)
        // Wait for dev-middleware's own listener, which runs after ours, to take in the pages.
        setImmediate(() => {
          if (!debuggers.includes(device)) open(device)
        })
      }
      socket.on('message', listener)
    },
  }
}
