/** Called with no payload: a listener re-reads the mailbox, so nothing about the envelope travels here. */
export type MailboxListener = () => void

/**
 * Which wake a stored envelope asks for (MSGR-8.1-SERVER). The only
 * envelope-derived bit that ever leaves the route, and the sender declares it
 * (the `callOffer` flag on PUT /v1/messages): the server cannot read the
 * ciphertext, so it never infers a call offer on its own.
 *
 * 'none' (MSGR-5.16-SERVER) is a typing indicator: a live socket still drains
 * it, but an offline or suspended device is never woken for it. Waking for it
 * let an opted-in iPhone show a "New message" alert (for older queued mail)
 * while the sender was only typing.
 *
 * 'alertable' (MSGR-1.17-SERVER) is a prekey or ciphertext envelope, the only
 * mail that may raise an APNs alert. 'ordinary' (sync, receipt, a call that is
 * not an offer) only ever gets a background wake, even while older
 * alert-worthy mail is still pending: that mail was alerted when it arrived,
 * and re-alerting for it let a Desktop draft sync re-ring the phone on every
 * typing pause.
 */
export type WakeKind = 'alertable' | 'ordinary' | 'call-offer' | 'none'

/**
 * Told which device got mail and which wake it asks for, and nothing else;
 * push wake (MSGR-1.8) needs the address because an offline device has no
 * per-device listener, and the kind (MSGR-8.1) to send a call offer as a VoIP push.
 */
export type MailboxAddressListener = (aci: string, deviceId: number, kind: WakeKind) => void

/**
 * The in-process "new mail for this device" signal. PUT /v1/messages fires it
 * after its transaction commits; WebSocket delivery (MSGR-1.7) and push wake
 * (MSGR-1.8) subscribe per (aci, deviceId). Only the device address is
 * carried, never a guid, sender or content.
 */
export class MailboxNotifier {
  private readonly listeners = new Map<string, Set<MailboxListener>>()
  private readonly everyDevice = new Set<MailboxAddressListener>()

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
   * Listen for new mail to every device; returns the unsubscribe function.
   * Per-device listeners run first, so a live socket (MSGR-1.7) has already
   * started its drain when push wake asks whether the device is connected.
   */
  subscribeAll(listener: MailboxAddressListener): () => void {
    this.everyDevice.add(listener)
    return () => {
      this.everyDevice.delete(listener)
    }
  }

  /**
   * Tell one device's listeners that its mailbox has new envelopes. A throwing
   * listener must not stop the others or fail the sender's already-committed
   * request, so each call is isolated and the error handed to onError. The
   * kind reaches only the every-device (push wake) listeners: a live socket
   * drains the mailbox the same way whatever the envelope is.
   */
  notify(
    aci: string,
    deviceId: number,
    onError: (err: unknown) => void = () => undefined,
    kind: WakeKind = 'ordinary',
  ): void {
    for (const listener of [...(this.listeners.get(mailboxKey(aci, deviceId)) ?? [])]) {
      try {
        listener()
      } catch (err) {
        onError(err)
      }
    }
    for (const listener of [...this.everyDevice]) {
      try {
        listener(aci, deviceId, kind)
      } catch (err) {
        onError(err)
      }
    }
  }

  /** How many every-device listeners there are (tests and diagnostics). */
  get allListenerCount(): number {
    return this.everyDevice.size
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
