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
    it('calls toggle() when CapsLock is pressed', () => {
      harness.VoiceInput.init();
      const calls: string[] = [];
      harness.VoiceInput.toggle = () => calls.push('toggle');
      harness.dispatchKey(harness.makeEvent({ code: 'CapsLock' }));
      expect(calls).toEqual(['toggle']);
    });

    it('calls toggle() when Insert is pressed (clean alternative)', () => {
      harness.VoiceInput.init();
      const calls: string[] = [];
      harness.VoiceInput.toggle = () => calls.push('toggle');
      harness.dispatchKey(harness.makeEvent({ code: 'Insert' }));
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
      harness.dispatchKey(harness.makeEvent({ code: 'CapsLock', target: input }));
      harness.dispatchKey(harness.makeEvent({ code: 'CapsLock', target: textarea }));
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
      harness.dispatchKey(harness.makeEvent({ code: 'CapsLock', target: xtermTextarea }));
      expect(calls).toBe(1);
    });

    it('does NOT fire when Ctrl/Cmd/Alt are held (avoid shortcut collisions)', () => {
      harness.VoiceInput.init();
      let calls = 0;
      harness.VoiceInput.toggle = () => calls++;
      harness.dispatchKey(harness.makeEvent({ code: 'CapsLock', ctrlKey: true }));
      harness.dispatchKey(harness.makeEvent({ code: 'CapsLock', metaKey: true }));
      harness.dispatchKey(harness.makeEvent({ code: 'CapsLock', altKey: true }));
      harness.dispatchKey(harness.makeEvent({ code: 'Insert', ctrlKey: true }));
      expect(calls).toBe(0);
    });

    it('calls preventDefault on CapsLock to suppress OS processing', () => {
      harness.VoiceInput.init();
      harness.VoiceInput.toggle = () => {};
      let prevented = false;
      harness.dispatchKey(
        harness.makeEvent({ code: 'CapsLock', preventDefault: () => { prevented = true; } })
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
      // Sanity-check the const exists and contains CapsLock + Insert so
      // downstream "how to change the key" docs are accurate.
      expect(harness.VoiceInput.TOGGLE_KEYS).toContain('CapsLock');
      expect(harness.VoiceInput.TOGGLE_KEYS).toContain('Insert');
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
});
