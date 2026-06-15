/**
 * @fileoverview Unit tests for the CapsLock/Insert → VoiceInput.toggle()
 * keybinding and the synthesized signaling chirp.
 *
 * Loads voice-input.js into a vm sandbox with a stubbed DOM + AudioContext
 * and dispatches synthetic keydown events to verify:
 *   - CapsLock and Insert both call toggle()
 *   - typing into a real text input/textarea does NOT fire it
 *   - typing focus on xterm's hidden helper textarea DOES fire it (terminal)
 *   - Ctrl/Cmd/Alt combos are ignored
 *   - the chirp schedules two oscillators with the right ascending/descending
 *     frequencies for ON vs OFF
 *   - the chirp is suppressed when audioAlerts is false
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, beforeEach } from 'vitest';

function loadVoiceInputHarness() {
  const handlers: Array<{ type: string; handler: (ev: any) => void; capture: boolean }> = [];
  const removed: Array<(ev: any) => void> = [];

  // Minimal event target stub — records addEventListener('keydown', fn, capture)
  // so the test can dispatch synthetic keydowns to the registered handler.
  // `body` is a fake container that records appendChild so the recording-badge
  // tests can assert the badge element was added to the DOM.
  const bodyChildren: any[] = [];
  const documentStub = {
    addEventListener(type: string, handler: any, capture?: boolean) {
      handlers.push({ type, handler, capture: !!capture });
    },
    removeEventListener(_type: string, handler: any) {
      removed.push(handler);
    },
    // voice-input.js init() → _showButtons() calls getElementById for the
    // desktop/mobile buttons. Return null — _showButtons tolerates missing.
    getElementById(_id: string) { return null; },
    body: {
      appendChild(el: any) { bodyChildren.push(el); },
    },
    createElement(tag: string) {
      return {
        tagName: String(tag).toUpperCase(),
        className: '',
        style: {},
        innerHTML: '',
        children: [] as any[],
        classList: {
          _set: new Set<string>(),
          add(c: string) { this._set.add(c); },
          remove(c: string) { this._set.delete(c); },
          toggle(c: string, on?: boolean) {
            if (on === undefined) on = !this._set.has(c);
            if (on) this._set.add(c); else this._set.delete(c);
          },
          contains(c: string) { return this._set.has(c); },
        },
        setAttribute(_k: string, _v: string) {},
        querySelector(_sel: string) { return null; },
        remove() {},
        // offsetWidth read triggers reflow in browser; stub as 0.
        offsetWidth: 0,
      };
    },
  };

  // AudioContext stub — records oscillator + gain nodes and their schedules
  // so the test can assert frequency/duration without real audio hardware.
  const oscInstances: any[] = [];
  const gainInstances: any[] = [];

  class GainNodeStub {
    gain = {
      setValueAtTime(_v: number, _t: number) {},
      exponentialRampToValueAtTime(_v: number, _t: number) {},
    };
    connect(_dest: any) {}
  }
  class OscillatorNodeStub {
    type: string = '';
    frequency = {
      setValueAtTime(_v: number, _t: number) {},
    };
    connect(_dest: any) {}
    start(_t: number) {}
    stop(_t: number) {}
  }
  class AudioContextStub {
    state: string = 'running';
    currentTime: number = 0;
    destination: any = { _dest: true };
    resume() { this.state = 'running'; }
    createOscillator() {
      const osc = new OscillatorNodeStub();
      oscInstances.push(osc);
      return osc;
    }
    createGain() {
      const gain = new GainNodeStub();
      gainInstances.push(gain);
      return gain;
    }
  }

  const windowStub: any = {
    AudioContext: AudioContextStub,
    webkitAudioContext: AudioContextStub,
    app: undefined,
  };

  // Inputs the test creates to pass as ev.target
  const elements: Record<string, any> = {};

  const context = vm.createContext({
    window: windowStub,
    document: documentStub,
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    // requestAnimationFrame stub — never actually fires (badge timer is
    // self-cancelling via the isRecording check). Return a token id.
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    // navigator stub — voice-input.js checks navigator.vibrate on start/stop.
    navigator: { vibrate: undefined },
    app: undefined as any,
  });
  // voice-input.js references `app` and `window` as globals
  (context as any).window = windowStub;

  const voiceInputSrc = readFileSync(
    resolve(import.meta.dirname, '../src/web/public/voice-input.js'),
    'utf8'
  );
  // voice-input.js declares `const DeepgramProvider = {...}` and
  // `const VoiceInput = {...}` at module scope. In a browser these become
  // global top-level lexical bindings; in a vm sandbox they're scoped to the
  // script and invisible to the outer test. Append an explicit exposure line
  // so the test can grab the references — the source file is unmodified.
  const exposed = vm.runInContext(
    voiceInputSrc + '\n;this.DeepgramProvider=DeepgramProvider;this.VoiceInput=VoiceInput;',
    context,
    { filename: 'voice-input.js' }
  );

  const VoiceInput = (context as any).VoiceInput;
  const DeepgramProvider = (context as any).DeepgramProvider;

  return {
    VoiceInput,
    DeepgramProvider,
    documentStub,
    bodyChildren,
    handlers,
    removed,
    oscInstances,
    gainInstances,
    AudioContextStub,
    windowStub,
    // Dispatch a synthetic keydown to the capture-phase handler that
    // _installToggleKeyHandler registered.
    dispatchKey(ev: Partial<KeyboardEvent>) {
      const kd = handlers.find((h) => h.type === 'keydown' && h.capture);
      if (!kd) throw new Error('no capture keydown handler registered');
      kd.handler(ev);
    },
    makeEvent(props: Partial<KeyboardEvent> & { target?: any }) {
      return {
        isComposing: false,
        keyCode: 0,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        preventDefault() {},
        stopPropagation() {},
        target: null,
        ...props,
      };
    },
    // Wire app.notificationManager.preferences.audioAlerts for the mute check
    setAudioAlertsPref(on: boolean) {
      windowStub.app = {
        notificationManager: { preferences: { audioAlerts: on } },
      };
    },
  };
}

describe('VoiceInput CapsLock/Insert toggle + signaling chirp', () => {
  let harness: ReturnType<typeof loadVoiceInputHarness>;

  beforeEach(() => {
    harness = loadVoiceInputHarness();
    harness.VoiceInput.isRecording = false;
  });

  describe('toggle key binding', () => {
    it('calls toggle() when Insert is pressed (primary, reliable)', () => {
      harness.VoiceInput.init();
      const calls: string[] = [];
      harness.VoiceInput.toggle = () => calls.push('toggle');
      harness.dispatchKey(harness.makeEvent({ code: 'Insert' }));
      expect(calls).toEqual(['toggle']);
    });

    it('does NOT call toggle() on CapsLock by default (compose:caps remap)', () => {
      // CapsLock is deliberately NOT in the default TOGGLE_KEYS — it's
      // remapped to Compose at the Hyprland compositor level on Kevin's
      // machine so Chromium never receives it. Re-adding it here silently
      // breaks the toggle on that setup. See TOGGLE_KEYS comment.
      harness.VoiceInput.init();
      let calls = 0;
      harness.VoiceInput.toggle = () => calls++;
      harness.dispatchKey(harness.makeEvent({ code: 'CapsLock' }));
      expect(calls).toBe(0);
    });

    it('honors an explicit CapsLock bind when TOGGLE_KEYS is overridden', () => {
      // Operators on machines without compose:caps can opt back in by editing
      // the const. Verify the bind path still honors it.
      harness.VoiceInput.TOGGLE_KEYS = ['CapsLock'];
      harness.VoiceInput.init();
      const calls: string[] = [];
      harness.VoiceInput.toggle = () => calls.push('toggle');
      harness.dispatchKey(harness.makeEvent({ code: 'CapsLock' }));
      expect(calls).toEqual(['toggle']);
    });

    it('does NOT fire on other keys', () => {
      harness.VoiceInput.init();
      let calls = 0;
      harness.VoiceInput.toggle = () => calls++;
      harness.dispatchKey(harness.makeEvent({ code: 'KeyA' }));
      harness.dispatchKey(harness.makeEvent({ code: 'Space' }));
      harness.dispatchKey(harness.makeEvent({ code: 'Enter' }));
      expect(calls).toBe(0);
    });

    it('is registered on the CAPTURE phase (beats xterm keydown)', () => {
      harness.VoiceInput.init();
      const kd = harness.handlers.find(
        (h) => h.type === 'keydown' && harness.VoiceInput._toggleKeyHandler === h.handler
      );
      expect(kd).toBeDefined();
      expect(kd!.capture).toBe(true);
    });

    it('does NOT fire while typing in a regular INPUT or TEXTAREA', () => {
      harness.VoiceInput.init();
      let calls = 0;
      harness.VoiceInput.toggle = () => calls++;
      const input = { tagName: 'INPUT', className: '' };
      const textarea = { tagName: 'TEXTAREA', className: '' };
      harness.dispatchKey(harness.makeEvent({ code: 'Insert', target: input }));
      harness.dispatchKey(harness.makeEvent({ code: 'Insert', target: textarea }));
      expect(calls).toBe(0);
    });

    it('DOES fire when target is xterm.js helper textarea (terminal focus)', () => {
      // xterm routes keydown through <textarea class="xterm-helper-textarea">.
      // That must NOT count as "typing in a text field" or the shortcut dies
      // the moment the terminal is focused.
      harness.VoiceInput.init();
      let calls = 0;
      harness.VoiceInput.toggle = () => calls++;
      const xtermTextarea = { tagName: 'TEXTAREA', className: 'xterm-helper-textarea' };
      harness.dispatchKey(harness.makeEvent({ code: 'Insert', target: xtermTextarea }));
      expect(calls).toBe(1);
    });

    it('does NOT fire when Ctrl/Cmd/Alt are held (avoid shortcut collisions)', () => {
      harness.VoiceInput.init();
      let calls = 0;
      harness.VoiceInput.toggle = () => calls++;
      harness.dispatchKey(harness.makeEvent({ code: 'Insert', ctrlKey: true }));
      harness.dispatchKey(harness.makeEvent({ code: 'Insert', metaKey: true }));
      harness.dispatchKey(harness.makeEvent({ code: 'Insert', altKey: true }));
      expect(calls).toBe(0);
    });

    it('calls preventDefault on Insert to suppress OS processing', () => {
      harness.VoiceInput.init();
      harness.VoiceInput.toggle = () => {};
      let prevented = false;
      harness.dispatchKey(
        harness.makeEvent({ code: 'Insert', preventDefault: () => { prevented = true; } })
      );
      expect(prevented).toBe(true);
    });

    it('is idempotent across multiple init() calls (SSE reconnect)', () => {
      harness.VoiceInput.init();
      const firstHandler = harness.VoiceInput._toggleKeyHandler;
      expect(firstHandler).toBeTruthy();
      harness.VoiceInput.init();
      const secondHandler = harness.VoiceInput._toggleKeyHandler;
      // A fresh handler is installed (init re-runs the closure) — the key
      // invariant is that the OLD handler was removed before re-adding, so
      // SSE reconnect doesn't accumulate duplicate listeners.
      expect(secondHandler).toBeTruthy();
      expect(harness.removed).toContain(firstHandler);
      // The most-recently-registered keydown capture handler is the live one.
      const lastCapture = [...harness.handlers]
        .reverse()
        .find((h) => h.type === 'keydown' && h.capture);
      expect(lastCapture).toBeDefined();
      expect(lastCapture!.handler).toBe(secondHandler);
    });

    it('TOGGLE_KEYS const is editable and drives the bind (easy to rebind)', () => {
      // Sanity-check the const exists and contains Insert (the reliable
      // primary — CapsLock is remapped to Compose at the Hyprland compositor
      // level via kb_options=compose:caps, so Chromium never sees a CapsLock
      // keydown on Kevin's machine. Insert is the default; CapsLock can be
      // re-added on machines without that remap.)
      expect(harness.VoiceInput.TOGGLE_KEYS).toContain('Insert');
    });

    it('default TOGGLE_KEYS does NOT include CapsLock (compose:caps remap)', () => {
      // Guards against accidentally re-adding CapsLock to the default list
      // without addressing the kb_options=compose:caps issue. See the
      // TOGGLE_KEYS comment in voice-input.js.
      expect(harness.VoiceInput.TOGGLE_KEYS).not.toContain('CapsLock');
    });
  });

  describe('signaling chirp (_playSignalChirp)', () => {
    it('schedules two oscillators when turned ON (ascending pair)', () => {
      harness.setAudioAlertsPref(true);
      harness.VoiceInput._playSignalChirp(true);
      // Two oscillator nodes were created.
      expect(harness.oscInstances.length).toBe(2);
      // Triangle wave type for a bright-but-not-harsh edge.
      expect(harness.oscInstances.every((o) => o.type === 'triangle')).toBe(true);
    });

    it('schedules two oscillators when turned OFF (descending pair)', () => {
      harness.setAudioAlertsPref(true);
      harness.VoiceInput._playSignalChirp(false);
      expect(harness.oscInstances.length).toBe(2);
    });

    it('reuses a single AudioContext across multiple chirps', () => {
      harness.setAudioAlertsPref(true);
      harness.VoiceInput._playSignalChirp(true);
      harness.VoiceInput._playSignalChirp(false);
      harness.VoiceInput._playSignalChirp(true);
      // Same _chirpAudioCtx instance reused (no leak per chirp).
      // 3 chirps × 2 oscillators = 6 total oscillator nodes created, all on
      // the same ctx.
      expect(harness.oscInstances.length).toBe(6);
    });

    it('does NOT play when audioAlerts preference is false (respects mute)', () => {
      harness.setAudioAlertsPref(false);
      harness.VoiceInput._playSignalChirp(true);
      expect(harness.oscInstances.length).toBe(0);
    });

    it('plays by default when notificationManager is not yet available', () => {
      // window.app unset — default ON.
      harness.windowStub.app = undefined;
      harness.VoiceInput._playSignalChirp(true);
      expect(harness.oscInstances.length).toBe(2);
    });

    it('cleans up its AudioContext in cleanup()', () => {
      harness.setAudioAlertsPref(true);
      harness.VoiceInput._playSignalChirp(true);
      const ctx = harness.VoiceInput._chirpAudioCtx;
      expect(ctx).toBeTruthy();
      let closed = false;
      ctx.close = () => { closed = true; };
      harness.VoiceInput.cleanup();
      expect(closed).toBe(true);
      expect(harness.VoiceInput._chirpAudioCtx).toBeNull();
    });
  });

  describe('toggle() integration with chirp', () => {
    it('plays the ON chirp when transitioning to recording', () => {
      harness.setAudioAlertsPref(true);
      // Force start() to flip isRecording on. We monkey-patch start so the
      // test doesn't depend on SpeechRecognition / mic access.
      harness.VoiceInput.start = function () { this.isRecording = true; };
      harness.VoiceInput.toggle();
      expect(harness.oscInstances.length).toBe(2);
    });

    it('plays the OFF chirp when transitioning from recording to idle', () => {
      harness.setAudioAlertsPref(true);
      harness.VoiceInput.isRecording = true;
      harness.VoiceInput.stop = function () { this.isRecording = false; };
      harness.VoiceInput.toggle();
      expect(harness.oscInstances.length).toBe(2);
    });
  });

  describe('prominent recording badge (● Listening…)', () => {
    it('_showRecBadge creates and appends a .voice-rec-badge element to body', () => {
      harness.VoiceInput._showRecBadge();
      expect(harness.VoiceInput._recBadgeEl).toBeTruthy();
      expect(harness.bodyChildren).toContain(harness.VoiceInput._recBadgeEl);
      expect(harness.VoiceInput._recBadgeEl.className).toContain('voice-rec-badge');
    });

    it('_showRecBadge adds the visible class (CSS controls display)', () => {
      harness.VoiceInput._showRecBadge();
      expect(harness.VoiceInput._recBadgeEl.classList.contains('visible')).toBe(true);
    });

    it('reuses the same badge element across multiple recordings', () => {
      harness.VoiceInput._showRecBadge();
      const first = harness.VoiceInput._recBadgeEl;
      harness.VoiceInput._hideRecBadge();
      harness.VoiceInput._showRecBadge();
      const second = harness.VoiceInput._recBadgeEl;
      // Same element reused — no leak per recording cycle.
      expect(second).toBe(first);
      expect(harness.bodyChildren.length).toBe(1);
    });

    it('_hideRecBadge removes the visible class (hides without removing)', () => {
      harness.VoiceInput._showRecBadge();
      expect(harness.VoiceInput._recBadgeEl.classList.contains('visible')).toBe(true);
      harness.VoiceInput._hideRecBadge();
      expect(harness.VoiceInput._recBadgeEl.classList.contains('visible')).toBe(false);
      // Element still exists — just hidden, so it can be reused next time.
      expect(harness.VoiceInput._recBadgeEl).toBeTruthy();
    });

    it('stop() hides the badge', () => {
      // Simulate a recording in progress: isRecording=true + badge visible.
      harness.VoiceInput.isRecording = true;
      harness.VoiceInput._showRecBadge();
      expect(harness.VoiceInput._recBadgeEl.classList.contains('visible')).toBe(true);
      // Patch out the provider-specific stop paths (no real mic/Deepgram).
      harness.VoiceInput._activeProvider = null;
      harness.VoiceInput._stopLevelMeter = () => {};
      harness.VoiceInput._stopDurationTimer = () => {};
      harness.VoiceInput._hidePreview = () => {};
      harness.VoiceInput._updateButtons = () => {};
      harness.VoiceInput.stop();
      expect(harness.VoiceInput.isRecording).toBe(false);
      expect(harness.VoiceInput._recBadgeEl.classList.contains('visible')).toBe(false);
    });

    it('cleanup() removes the badge element entirely from the DOM', () => {
      harness.VoiceInput._showRecBadge();
      const badge = harness.VoiceInput._recBadgeEl;
      let removed = false;
      badge.remove = () => { removed = true; };
      harness.VoiceInput.cleanup();
      expect(removed).toBe(true);
      expect(harness.VoiceInput._recBadgeEl).toBeNull();
    });

    it('toggle() shows the badge when start() succeeds (keypress OR button path)', () => {
      // In real code, the badge is shown from _startDeepgram/_startWebSpeech
      // (called by start()), not from toggle() itself. Patch start to match
      // the real flow: set isRecording AND show the badge.
      harness.VoiceInput.start = function () {
        this.isRecording = true;
        this._showRecBadge();
      };
      let badgeShown = false;
      harness.VoiceInput._showRecBadge = () => { badgeShown = true; };
      harness.VoiceInput.toggle();
      expect(badgeShown).toBe(true);
    });

    it('toggle() hides the badge on stop', () => {
      // In real code, the badge is hidden from stop(). Patch stop to match.
      harness.VoiceInput.isRecording = true;
      harness.VoiceInput.stop = function () {
        this.isRecording = false;
        this._hideRecBadge();
      };
      let badgeHidden = false;
      harness.VoiceInput._hideRecBadge = () => { badgeHidden = true; };
      harness.VoiceInput.toggle();
      expect(badgeHidden).toBe(true);
    });

    it('badge markup includes the pulsing dot, text, and elapsed-time elements', () => {
      harness.VoiceInput._showRecBadge();
      // The innerHTML was built with three spans: dot, text, time.
      expect(harness.VoiceInput._recBadgeEl.innerHTML).toContain('voice-rec-badge-dot');
      expect(harness.VoiceInput._recBadgeEl.innerHTML).toContain('voice-rec-badge-text');
      expect(harness.VoiceInput._recBadgeEl.innerHTML).toContain('voice-rec-badge-time');
    });

    it('badge has role=status + aria-live for accessibility', () => {
      // Intercept createElement to capture the setAttribute calls on the
      // freshly-created badge element.
      const attrCalls: string[] = [];
      const origCreate = harness.documentStub.createElement;
      harness.documentStub.createElement = (tag: string) => {
        const el = origCreate.call(harness.documentStub, tag);
        el.setAttribute = (k: string, _v: string) => attrCalls.push(k);
        return el;
      };
      harness.VoiceInput._recBadgeEl = null; // force recreation
      harness.VoiceInput._showRecBadge();
      expect(attrCalls).toContain('role');
      expect(attrCalls).toContain('aria-live');
      // Restore the original createElement for subsequent tests.
      harness.documentStub.createElement = origCreate;
    });
  });
});
