/** Called with no payload: a listener re-reads the mailbox, so nothing about the envelope travels here. */
export type MailboxListener = () => void

/**
 * The in-process "new mail for this device" signal. PUT /v1/messages fires it
 * after its transaction commits; WebSocket delivery (MSGR-1.7) and push wake
 * (MSGR-1.8) subscribe per (aci, deviceId). Only the device address is
 * carried, never a guid, sender or content.
 */
export class MailboxNotifier {
  private readonly listeners = new Map<string, Set<MailboxListener>>()

  /** Listen for new mail to one device; returns the unsubscribe function. */
  subscribe(aci: string, deviceId: number, listener: MailboxListener): () => void {
    const key = mailboxKey(aci, deviceId)
    let set = this.listeners.get(key)
    if (set === undefined) {
      set = new Set()
      this.listeners.set(key, set)
    }
    set.add(listener)
    return () => {
      const current = this.listeners.get(key)
      if (current === undefined) return
      current.delete(listener)
      if (current.size === 0) this.listeners.delete(key)
    }
  }

  /**
   * Tell one device's listeners that its mailbox has new envelopes. A throwing
   * listener must not stop the others or fail the sender's already-committed
   * request, so each call is isolated and the error handed to onError.
   */
  notify(aci: string, deviceId: number, onError: (err: unknown) => void = () => undefined): void {
    const set = this.listeners.get(mailboxKey(aci, deviceId))
    if (set === undefined) return
    for (const listener of [...set]) {
      try {
        listener()
      } catch (err) {
        onError(err)
      }
    }
  }

  /** How many listeners one device has (tests and diagnostics). */
  listenerCount(aci: string, deviceId: number): number {
    return this.listeners.get(mailboxKey(aci, deviceId))?.size ?? 0
  }
}

// acis are stored lowercase (device auth and the routes normalise them), so the key is stable.
function mailboxKey(aci: string, deviceId: number): string {
  return `${aci.toLowerCase()}.${deviceId}`
}
