/**
 * @fileoverview Voice input with Deepgram Nova-3 (primary) and Web Speech API (fallback).
 *
 * Defines two singleton objects:
 *
 * - DeepgramProvider — Direct browser-to-Deepgram WebSocket connection for speech-to-text.
 *   Captures audio via MediaRecorder, streams chunks every 250ms, handles KeepAlive pings,
 *   auto-detects MIME type (opus/webm/mp4), and supports custom key terms for dev vocabulary.
 *
 * - VoiceInput — High-level voice input controller. Toggle mode: tap mic to start, tap
 *   again to stop. Auto-stops after 3s silence. Shows floating preview overlay with recording
 *   indicator, level meter (AnalyserNode), and elapsed timer. Two insert modes: "direct"
 *   (inject into local echo overlay or PTY) and "compose" (editable textarea overlay).
 *   Includes a temporary green Send button that replaces the settings gear icon after voice input.
 *   Web Speech API has auto-retry (up to 2x) for premature onend and iOS Safari stability check.
 *
 * @globals {object} DeepgramProvider
 * @globals {object} VoiceInput
 *
 * @dependency mobile-handlers.js (MobileDetection for device checks)
 * @dependency app.js (uses global `app` for sendInput, showToast, terminal focus)
 * @loadorder 3 of 15 — loaded after mobile-handlers.js, before notification-manager.js
 */

// Codeman — Voice input with Deepgram Nova-3 and Web Speech API fallback
// Loaded after mobile-handlers.js, before app.js

// ═══════════════════════════════════════════════════════════════
// Voice Input (Deepgram Nova-3 + Web Speech API fallback)
// ═══════════════════════════════════════════════════════════════

/**
 * DeepgramProvider - Speech-to-text via Deepgram Nova-3 WebSocket API.
 * Direct browser-to-Deepgram connection (no server proxy).
 * Uses MediaRecorder to capture audio and streams via WebSocket.
 */
const DeepgramProvider = {
  _ws: null,
  _mediaRecorder: null,
  _stream: null,
  _silenceTimeout: null,
  _keepAliveInterval: null,
  _onResult: null,
  _onError: null,
  _onEnd: null,

  /**
   * Start streaming audio to Deepgram.
   * @param {object} opts - { apiKey, language, keyterms[], onResult(text, isFinal), onError(msg), onEnd(), onStream(stream) }
   */
  async start(opts) {
    this._onResult = opts.onResult;
    this._onError = opts.onError;
    this._onEnd = opts.onEnd;

    // 1. Get microphone access
    if (!navigator.mediaDevices?.getUserMedia) {
      this._onError?.('Microphone requires a secure context (HTTPS). Use --https flag or access via localhost.');
      this._cleanup();
      return;
    }
    try {
      this._stream = await navigator.mediaDevices.getUserMedia({
        audio: { noiseSuppression: true, echoCancellation: true, autoGainControl: true }
      });
    } catch (err) {
      const msg = err.name === 'NotAllowedError'
        ? 'Microphone access denied. Check browser settings.'
        : 'Microphone error: ' + err.message;
      this._onError?.(msg);
      this._cleanup();
      return;
    }
    // Notify caller so it can set up audio level meter
    opts.onStream?.(this._stream);

    // 2. Detect best supported MIME type for MediaRecorder
    const mimeTypes = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
    this._selectedMime = null;
    for (const mt of mimeTypes) {
      if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mt)) {
        this._selectedMime = mt;
        break;
      }
    }

    // 3. Build WebSocket URL (no encoding param — Deepgram auto-detects from container format)

    const params = new URLSearchParams({
      model: 'nova-3',
      smart_format: 'false',
      punctuate: 'false',
      interim_results: 'true',
      utterance_end_ms: '1500',
      vad_events: 'true',
    });
    if (opts.language && opts.language !== 'multi') {
      params.set('language', opts.language);
    } else if (opts.language === 'multi') {
      params.set('detect_language', 'true');
    }
    if (opts.keyterms?.length) {
      for (const term of opts.keyterms) {
        const trimmed = term.trim();
        if (trimmed) params.append('keyterm', trimmed + ':2');
      }
    }

    // 4. Connect WebSocket (trim API key to avoid whitespace auth failures)
    const apiKey = (opts.apiKey || '').trim();
    if (!apiKey) {
      this._onError?.('No Deepgram API key configured. Add one in Settings > Voice.');
      this._cleanup();
      return;
    }
    const wsUrl = `wss://api.deepgram.com/v1/listen?${params}`;
    try {
      this._ws = new WebSocket(wsUrl, ['token', apiKey]);
    } catch (err) {
      this._onError?.('Failed to connect to Deepgram: ' + err.message);
      this._cleanup();
      return;
    }

    this._ws.onopen = () => {
      // 5. Send KeepAlive every 8s to prevent Deepgram from closing idle connections
      // (covers the gap before MediaRecorder produces its first chunk)
      this._keepAliveInterval = setInterval(() => {
        if (this._ws?.readyState === WebSocket.OPEN) {
          try { this._ws.send(JSON.stringify({ type: 'KeepAlive' })); } catch (_e) { /* ignore */ }
        }
      }, 8000);
      // 6. Start MediaRecorder once connected
      this._startRecording();
    };

    this._ws.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.type === 'Results' && data.channel?.alternatives?.[0]) {
          const alt = data.channel.alternatives[0];
          const transcript = alt.transcript || '';
          if (transcript) {
            const isFinal = data.is_final === true;
            this._onResult?.(transcript, isFinal);
            this._resetSilenceTimeout();
          }
        }
      } catch (_e) {
        // Ignore parse errors for non-JSON messages
      }
    };

    this._ws.onerror = () => {
      // WebSocket onerror doesn't carry useful info — onclose handles it
    };

    this._ws.onclose = (event) => {
      clearInterval(this._keepAliveInterval);
      this._keepAliveInterval = null;
      if (event.code === 1008) {
        this._onError?.('Authentication failed. Check your Deepgram API key in Settings > Voice.');
      } else if (event.code === 1006) {
        // 1006 = abnormal closure (no close frame). Usually auth failure, expired key, or no credits.
        this._onError?.('Deepgram connection failed (1006). Check your API key is valid and has credits in Settings > Voice.');
      } else if (event.code !== 1000) {
        this._onError?.('Deepgram connection closed: ' + (event.reason || `code ${event.code}`));
      }
      this._stopRecording();
      this._onEnd?.();
    };
  },

  _startRecording() {
    if (!this._stream || !this._ws || this._ws.readyState !== WebSocket.OPEN) return;

    const recorderOpts = this._selectedMime ? { mimeType: this._selectedMime } : {};
    try {
      this._mediaRecorder = new MediaRecorder(this._stream, recorderOpts);
    } catch (err) {
      this._onError?.('MediaRecorder failed: ' + err.message);
      this._cleanup();
      return;
    }

    this._mediaRecorder.ondataavailable = (event) => {
      if (event.data.size > 0 && this._ws?.readyState === WebSocket.OPEN) {
        this._ws.send(event.data);
      }
    };

    this._mediaRecorder.start(250); // Send chunks every 250ms
    this._resetSilenceTimeout();
  },

  _stopRecording() {
    if (this._mediaRecorder && this._mediaRecorder.state !== 'inactive') {
      try { this._mediaRecorder.stop(); } catch (_e) { /* already stopped */ }
    }
    // Stop all mic tracks
    if (this._stream) {
      this._stream.getTracks().forEach(t => t.stop());
    }
  },

  _resetSilenceTimeout() {
    clearTimeout(this._silenceTimeout);
    this._silenceTimeout = setTimeout(() => {
      this.stop();
    }, 3000);
  },

  stop() {
    clearTimeout(this._silenceTimeout);
    this._silenceTimeout = null;
    clearInterval(this._keepAliveInterval);
    this._keepAliveInterval = null;
    this._stopRecording();
    // Detach WS handlers before closing to prevent stale onclose from
    // killing a subsequent recording that starts before the close completes
    if (this._ws) {
      this._ws.onclose = null;
      this._ws.onmessage = null;
      this._ws.onerror = null;
      if (this._ws.readyState === WebSocket.OPEN) {
        try { this._ws.close(1000); } catch (_e) { /* ignore */ }
      }
      this._ws = null;
    }
    // Save onEnd before nulling — must notify VoiceInput when silence timeout
    // triggers stop internally (VoiceInput.onEnd guards with isRecording check)
    const onEnd = this._onEnd;
    this._onResult = null;
    this._onError = null;
    this._onEnd = null;
    onEnd?.();
  },

  _cleanup() {
    this.stop();
    this._mediaRecorder = null;
    this._stream = null;
    this._selectedMime = null;
  }
};

/**
 * VoiceInput - Speech-to-text with Deepgram Nova-3 (primary) and Web Speech API (fallback).
 * Toggle mode: tap mic to start, tap again to stop. Auto-stops after silence.
 * Shows interim transcription in a floating preview overlay.
 * Inserts final text into the active session (user presses Enter to submit).
 */
const VoiceInput = {
  recognition: null,
  isRecording: false,
  supported: false,
  silenceTimeout: null,
  previewEl: null,
  _lastTranscript: '',
  _stabilityTimer: null,
  _accumulatedFinal: '',
  _activeProvider: null, // 'deepgram' | 'webspeech' | null
  _recordingStartedAt: 0, // timestamp when recording started
  _retryCount: 0, // auto-retry counter for premature Web Speech API ends
  _hasReceivedResult: false, // whether any speech result came in this session
  _durationInterval: null, // timer for updating elapsed time display
  _analyser: null, // AudioContext analyser for level meter
  _analyserSource: null, // MediaStreamSource for level meter
  _audioContext: null, // AudioContext for level meter
  _levelAnimFrame: null, // rAF handle for level meter
  _chirpAudioCtx: null, // Dedicated AudioContext for the signaling chirp (separate from level meter ctx so chirps can fire when not recording)
  _toggleKeyHandler: null, // stored ref so init() is idempotent across SSE reconnects
  _recBadgeEl: null, // fixed-position "● Listening…" badge (always-visible recording signal)
  _recBadgeTimer: null, // rAF/interval updating the badge's elapsed-seconds counter

  // Key codes that toggle voice listening from anywhere (terminal view, not
  // text inputs).
  //
  // DO NOT add 'CapsLock' back to this list by default. On Kevin's Hyprland
  // setup the compositor remaps CapsLock to the Compose key
  // (`kb_options = compose:caps` in ~/.config/hypr/input.conf), so Chromium
  // never receives a 'CapsLock' keydown — it arrives as a Compose sequence
  // instead and the toggle silently does nothing. Insert is untouched by
  // that remap and is the reliable primary on this machine. (If you want
  // CapsLock back on a machine without compose:caps, append it here.)
  TOGGLE_KEYS: ['Insert'],

  init() {
    this._initRecognition();
    // Always show buttons — if unsupported, toggle() shows a toast
    this._showButtons();
    this._installToggleKeyHandler();
  },

  // --- Deepgram config (localStorage only, never sent to server) ---

  _getDeepgramConfig() {
    try {
      return JSON.parse(localStorage.getItem('codeman-voice-settings') || '{}');
    } catch (_e) {
      return {};
    }
  },

  _saveDeepgramConfig(config) {
    localStorage.setItem('codeman-voice-settings', JSON.stringify(config));
  },

  _shouldUseDeepgram() {
    const cfg = this._getDeepgramConfig();
    return !!(cfg.apiKey && cfg.apiKey.trim());
  },

  /** Get the active provider name for display */
  getActiveProviderName() {
    if (this._shouldUseDeepgram()) return 'Deepgram Nova-3';
    if (this.supported) return 'Web Speech API';
    return 'None';
  },

  /** Try to create a SpeechRecognition instance */
  _initRecognition() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    this.supported = !!SR;
    if (!this.supported) return;

    this.recognition = new SR();
    this.recognition.continuous = true;
    this.recognition.interimResults = true;
    this.recognition.lang = 'en-US';
    this.recognition.maxAlternatives = 1;

    this.recognition.onresult = (e) => this._onWebSpeechResult(e);
    this.recognition.onerror = (e) => this._onWebSpeechError(e);
    this.recognition.onend = () => this._onWebSpeechEnd();
  },

  toggle() {
    const turningOn = !this.isRecording;
    if (this.isRecording) {
      this.stop();
    } else {
      this.start();
    }
    // Play the signaling chirp AFTER initiating the state change so the
    // sound matches the result (ascending if we started, descending if we
    // stopped). If start() bails early (no active session / unsupported),
    // isRecording is still false and we play the OFF chirp to signal "nope".
    const nowOn = this.isRecording;
    if (nowOn !== turningOn) {
      // start() or stop() didn't actually flip the state — play the chirp
      // that matches the resulting state so the audio cue is honest.
      this._playSignalChirp(nowOn);
    } else {
      this._playSignalChirp(turningOn);
    }
  },

  /**
   * Install a global keydown listener that toggles voice listening when
   * CapsLock or Insert is pressed. Idempotent: safe to call multiple times
   * across SSE reconnects (stores the handler ref and removes the previous
   * listener before adding a new one).
   *
   * Guards:
   *   - Ignored while focus is in a text input/textarea/contenteditable so
   *     typing into the settings panel or modal fields doesn't fire it. The
   *     terminal view (xterm.js) uses a hidden <textarea> helper for input
   *     capture — that's deliberately excluded from the typing-target guard
   *     so the shortcut works from the terminal.
   *   - Ignored during CJK IME composition.
   *   - ignored when Ctrl/Meta/Alt are held (don't collide with Ctrl+Shift+V
   *     or other modified shortcuts).
   */
  _installToggleKeyHandler() {
    if (this._toggleKeyHandler) {
      document.removeEventListener('keydown', this._toggleKeyHandler, true);
    }
    const handler = (ev) => {
      if (this.TOGGLE_KEYS.indexOf(ev.code) === -1) return;
      if (ev.isComposing || ev.keyCode === 229) return;
      // Don't fire when the user is actively typing in a real text field.
      // xterm.js uses a hidden .xterm-helper-textarea for input routing —
      // skip the guard for that so the shortcut works from the terminal.
      if (this._isTypingTarget(ev.target)) return;
      // Don't collide with Ctrl/Cmd/Alt combos (Ctrl+Shift+V voice shortcut
      // stays separate; a modified CapsLock/Insert is almost certainly an
      // editor or OS shortcut the user wanted).
      if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
      ev.preventDefault();
      this.toggle();
    };
    this._toggleKeyHandler = handler;
    // Capture phase so we beat xterm's keydown → onData path. preventDefault
    // stops the OS from flipping the CapsLock LED state on browsers that
    // respect it (Chromium on Linux does NOT suppress the LED flip even with
    // preventDefault — see the notes in CHANGELOG / report).
    document.addEventListener('keydown', handler, true);
  },

  /**
   * Returns true if the event target is a real text-editing surface where
   * CapsLock/Insert should fall through (settings inputs, modals, regular
   * page textareas). The xterm.js hidden helper textarea is excluded so the
   * shortcut works while focus is on the terminal.
   */
  _isTypingTarget(target) {
    if (!target) return false;
    const tag = target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      // xterm.js routes keydown through a hidden <textarea class="xterm-helper-textarea">.
      // Treat it as the terminal, not a text input.
      if (typeof target.className === 'string' && target.className.indexOf('xterm-helper-textarea') !== -1) {
        return false;
      }
      return true;
    }
    if (target.isContentEditable) return true;
    return false;
  },

  /**
   * Play a short synthesized "signaling chirp" via the Web Audio API.
   * StarCraft radar/comms-ping style: bright, quick, two-tone.
   *   LISTEN-ON  = ascending pair  (~1046Hz → 1568Hz, ~70ms each)
   *   LISTEN-OFF = descending pair (1568Hz → 1046Hz, ~70ms each)
   * Square-ish wave (triangle for a cleaner edge than sine but less harsh
   * than square), gain ~0.08, tiny attack/decay envelope to avoid clicks.
   *
   * Defaults ON. Respects the existing audioAlerts preference
   * (notification-manager.js) if the user has muted audio alerts —
   * the chirp is muted alongside other UI sounds. We read the preference
   * fresh on each call so a mid-session toggle of the mute setting takes
   * effect immediately without re-init.
   */
  _playSignalChirp(on) {
    try {
      // Honor the global audio-alert mute (notification-manager preferences).
      // Default to playing if the preference object isn't available yet.
      if (window.app?.notificationManager?.preferences) {
        if (!window.app.notificationManager.preferences.audioAlerts) return;
      }
      if (!this._chirpAudioCtx) {
        const Ctor = window.AudioContext || window.webkitAudioContext;
        if (!Ctor) return;
        this._chirpAudioCtx = new Ctor();
      }
      const ctx = this._chirpAudioCtx;
      if (ctx.state === 'suspended') ctx.resume();
      const now = ctx.currentTime;
      // C6 = 1046.502, G6 = 1567.982. Ascending for ON, descending for OFF.
      const f1 = on ? 1046.502 : 1567.982;
      const f2 = on ? 1567.982 : 1046.502;
      const dur = 0.07; // per tone
      const gainPeak = 0.08;

      const scheduleTone = (startAt, freq) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, startAt);
        // Tiny attack (2ms) + decay to silence by end of tone to avoid clicks.
        gain.gain.setValueAtTime(0.0001, startAt);
        gain.gain.exponentialRampToValueAtTime(gainPeak, startAt + 0.002);
        gain.gain.exponentialRampToValueAtTime(0.0001, startAt + dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(startAt);
        osc.stop(startAt + dur + 0.005);
      };
      scheduleTone(now, f1);
      scheduleTone(now + dur, f2);
    } catch (_e) {
      // Audio not available — silently skip. The toggle still works.
    }
  },

  start() {
    if (this.isRecording) return;
    if (!app.activeSessionId) {
      app.showToast('No active session', 'warning');
      return;
    }
    this._retryCount = 0;

    if (this._shouldUseDeepgram()) {
      this._startDeepgram();
    } else {
      this._startWebSpeech();
    }
  },

  _startDeepgram() {
    const cfg = this._getDeepgramConfig();
    this.isRecording = true;
    this._activeProvider = 'deepgram';
    this._accumulatedFinal = '';
    this._lastTranscript = '';
    this._hasReceivedResult = false;
    this._recordingStartedAt = Date.now();
    this._updateButtons('recording');
    this._showPreview('Listening...', 'deepgram');
    this._showRecBadge();
    this._startDurationTimer();

    const keyterms = (cfg.keyterms || 'refactor, endpoint, middleware, callback, async, regex, TypeScript, npm, API, deploy, config, linter, env, webhook, schema, CLI, JSON, CSS, DOM, SSE, backend, frontend, localhost, dependencies, repository, merge, rebase, diff, commit, com')
      .split(',').map(t => t.trim()).filter(Boolean);

    DeepgramProvider.start({
      apiKey: cfg.apiKey,
      language: cfg.language || 'en-US',
      keyterms,
      onStream: (stream) => {
        this._startLevelMeter(stream);
      },
      onResult: (text, isFinal) => {
        if (!this.isRecording) return;
        this._hasReceivedResult = true;
        if (isFinal) {
          this._accumulatedFinal += text;
          this._hidePreview();
          this._insertText(this._accumulatedFinal);
          this.stop();
        } else {
          const display = this._accumulatedFinal + text;
          this._showPreview(display, 'deepgram');
        }
      },
      onError: (msg) => {
        const wasRecording = this.isRecording;
        this.stop();
        if (wasRecording) app.showToast(msg, 'error');
      },
      onEnd: () => {
        if (this.isRecording) {
          if (this._accumulatedFinal) {
            this._insertText(this._accumulatedFinal);
          }
          this.stop();
        }
      }
    });

    // Haptic feedback on mobile
    if (navigator.vibrate) navigator.vibrate(50);
  },

  _startWebSpeech() {
    // Lazy-init: retry if recognition was cleaned up or not available at page load
    if (!this.recognition) this._initRecognition();
    if (!this.supported) {
      if (!this._shouldUseDeepgram()) {
        app.showToast('Voice input not available. Configure Deepgram in Settings > Voice.', 'warning');
      } else {
        app.showToast('Voice input not supported in this browser', 'warning');
      }
      return;
    }
    this.isRecording = true;
    this._activeProvider = 'webspeech';
    this._accumulatedFinal = '';
    this._lastTranscript = '';
    this._hasReceivedResult = false;
    this._recordingStartedAt = Date.now();
    this._updateButtons('recording');
    this._showPreview('Listening...');
    this._showRecBadge();
    this._startDurationTimer();
    try {
      this.recognition.start();
    } catch (e) {
      // InvalidStateError = already started — ignore. Other errors = genuine failure.
      if (e.name !== 'InvalidStateError') {
        this.stop();
        app.showToast('Voice input failed to start: ' + e.message, 'error');
        return;
      }
    }
    this._resetSilenceTimeout();
    // Get mic stream for level meter (non-blocking — level meter is cosmetic)
    navigator.mediaDevices?.getUserMedia({ audio: true }).then(stream => {
      if (this.isRecording && this._activeProvider === 'webspeech') {
        this._webSpeechStream = stream;
        this._startLevelMeter(stream);
      } else {
        stream.getTracks().forEach(t => t.stop());
      }
    }).catch(() => { /* level meter just won't show */ });
    // Haptic feedback on mobile
    if (navigator.vibrate) navigator.vibrate(50);
  },

  stop() {
    if (!this.isRecording) return;
    this.isRecording = false;
    clearTimeout(this.silenceTimeout);
    clearTimeout(this._stabilityTimer);
    this.silenceTimeout = null;
    this._stabilityTimer = null;
    this._retryCount = 0;
    this._stopDurationTimer();
    this._stopLevelMeter();
    this._updateButtons('idle');
    this._hidePreview();
    this._hideRecBadge();

    if (this._activeProvider === 'deepgram') {
      DeepgramProvider.stop();
    } else if (this._activeProvider === 'webspeech') {
      try {
        this.recognition?.stop();
      } catch (_e) {
        // Already stopped — ignore
      }
      // Stop the mic stream we opened for the level meter
      if (this._webSpeechStream) {
        this._webSpeechStream.getTracks().forEach(t => t.stop());
        this._webSpeechStream = null;
      }
    }
    this._activeProvider = null;

    // Haptic feedback on mobile
    if (navigator.vibrate) navigator.vibrate([30, 50, 30]);
  },

  _onWebSpeechResult(event) {
    if (!this.isRecording) return;
    this._hasReceivedResult = true;
    this._resetSilenceTimeout();
    let interim = '';
    let finalText = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const transcript = event.results[i][0].transcript;
      if (event.results[i].isFinal) {
        finalText += transcript;
      } else {
        interim += transcript;
      }
    }

    if (finalText) {
      this._accumulatedFinal += finalText;
      this._hidePreview();
      this._insertText(this._accumulatedFinal);
      this.stop();
    } else if (interim) {
      const display = this._accumulatedFinal + interim;
      this._showPreview(display);
      // iOS Safari workaround: isFinal is always false.
      // Detect when interim results stop changing for 750ms → treat as final.
      this._iosStabilityCheck(interim);
    }
  },

  _onWebSpeechError(event) {
    // During auto-retry, 'aborted' and 'no-speech' errors are expected — ignore them
    if (this._retryCount > 0 && (event.error === 'aborted' || event.error === 'no-speech')) return;

    const wasRecording = this.isRecording;
    this.stop();
    if (!wasRecording) return;

    switch (event.error) {
      case 'not-allowed':
        app.showToast('Microphone access denied. Check browser settings.', 'error');
        break;
      case 'no-speech':
        // Silent — auto-stop is enough feedback
        break;
      case 'network':
        app.showToast('Voice input requires internet connection.', 'error');
        break;
      case 'aborted':
        // User cancelled — no message needed
        break;
      default:
        app.showToast('Voice input error: ' + event.error, 'error');
    }
  },

  _onWebSpeechEnd() {
    // Recognition ended (browser auto-stopped or we called stop())
    if (!this.isRecording) return;

    const elapsed = Date.now() - this._recordingStartedAt;
    // Web Speech API often fires onend prematurely on the first attempt (< 500ms, no results).
    // Auto-retry up to 2 times to avoid the "needs two clicks" problem.
    if (elapsed < 500 && !this._hasReceivedResult && this._retryCount < 2) {
      this._retryCount++;
      try {
        this.recognition.start();
      } catch (_e) {
        // If restart fails, fall through to stop
        if (this._accumulatedFinal) this._insertText(this._accumulatedFinal);
        this.stop();
      }
      return;
    }

    // Genuine end — finalize any accumulated text
    if (this._accumulatedFinal) {
      this._insertText(this._accumulatedFinal);
    }
    this.stop();
  },

  _insertText(text) {
    if (!app.activeSessionId || !text.trim()) return;
    const trimmed = text.trim();
    const mode = this._getDeepgramConfig().insertMode || 'direct';

    if (mode === 'compose') {
      // If a compose overlay is already open, populate its textarea instead of recreating
      const existingTextarea = document.querySelector('.voice-compose-overlay .paste-textarea');
      if (existingTextarea) {
        existingTextarea.value = trimmed;
        existingTextarea.focus();
        existingTextarea.selectionStart = existingTextarea.selectionEnd = trimmed.length;
      } else {
        this._showComposeOverlay(trimmed);
      }
    } else {
      // Direct mode: inject into local echo overlay if available, else send to PTY
      if (app._localEchoEnabled && app._localEchoOverlay) {
        app._localEchoOverlay.appendText(trimmed);
      } else {
        app.sendInput(trimmed).catch(() => {});
      }
      this._showVoiceSendBtn();
      setTimeout(() => { if (app.terminal) app.terminal.focus(); }, 150);
    }
  },

  /** Show a green Enter button by transforming the gear icon in-place */
  _showVoiceSendBtn() {
    // Find the gear button (mobile or desktop header)
    const gear = document.querySelector('.btn-settings-mobile') || document.querySelector('.btn-settings');
    if (!gear || gear.classList.contains('voice-send-active')) return;

    // Remove existing if any
    this._hideVoiceSendBtn();

    // Save original state
    this._voiceSendGear = gear;
    this._voiceSendOriginalHTML = gear.innerHTML;
    this._voiceSendOriginalOnclick = gear.getAttribute('onclick');

    // Transform into green send button
    gear.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>';
    gear.classList.add('voice-send-active');
    gear.removeAttribute('onclick');
    gear.title = 'Send (Enter)';

    // Click handler
    this._voiceSendHandler = () => {
      if (!app.activeSessionId) return;
      // Simulate Enter key: if local echo is active, flush its buffer + send \r;
      // otherwise just send \r directly to the PTY
      if (app._localEchoEnabled && app._localEchoOverlay) {
        const text = app._localEchoOverlay.pendingText || '';
        app._localEchoOverlay.clear();
        app._localEchoOverlay.suppressBufferDetection();
        if (text) app.sendInput(text).catch(() => {});
        setTimeout(() => app.sendInput('\r').catch(() => {}), 80);
      } else {
        app.sendInput('\r').catch(() => {});
      }
      // Blink then restore
      gear.classList.add('voice-send-blink');
      setTimeout(() => this._hideVoiceSendBtn(), 400);
    };
    gear.addEventListener('click', this._voiceSendHandler);
  },

  _hideVoiceSendBtn() {
    const gear = this._voiceSendGear;
    if (!gear) return;
    gear.removeEventListener('click', this._voiceSendHandler);
    gear.classList.remove('voice-send-active', 'voice-send-blink');
    gear.innerHTML = this._voiceSendOriginalHTML || '';
    if (this._voiceSendOriginalOnclick) {
      gear.setAttribute('onclick', this._voiceSendOriginalOnclick);
    }
    gear.title = 'App Settings';
    this._voiceSendGear = null;
    this._voiceSendHandler = null;
    this._voiceSendOriginalHTML = null;
    this._voiceSendOriginalOnclick = null;
  },

  /** Show an editable compose overlay so the user can review/edit before sending */
  _showComposeOverlay(text) {
    document.querySelector('.voice-compose-overlay')?.remove();
    const overlay = document.createElement('div');
    overlay.className = 'voice-compose-overlay paste-overlay';
    overlay.innerHTML = `
      <div class="paste-dialog">
        <textarea class="paste-textarea">${text.replace(/</g, '&lt;')}</textarea>
        <div class="paste-actions">
          <button class="paste-cancel">Cancel</button>
          <button class="paste-new"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg> New</button>
          <button class="paste-send">Send</button>
        </div>
      </div>
    `;
    const textarea = overlay.querySelector('textarea');
    const send = () => {
      const val = textarea.value.trim();
      overlay.remove();
      if (val) app.sendInput(val + '\r').catch(() => {});
    };
    const cancel = () => overlay.remove();
    const newInput = () => {
      textarea.value = '';
      textarea.blur();
      this.start();
    };
    overlay.querySelector('.paste-cancel').addEventListener('click', cancel);
    overlay.querySelector('.paste-new').addEventListener('click', newInput);
    overlay.querySelector('.paste-send').addEventListener('click', send);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) cancel(); });
    document.body.appendChild(overlay);
    textarea.focus();
    textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
  },

  _resetSilenceTimeout() {
    clearTimeout(this.silenceTimeout);
    this.silenceTimeout = setTimeout(() => {
      if (this.isRecording) {
        // Finalize any accumulated text before stopping
        if (this._accumulatedFinal) {
          this._insertText(this._accumulatedFinal);
        }
        this.stop();
      }
    }, 3000);
  },

  _iosStabilityCheck(transcript) {
    if (transcript !== this._lastTranscript) {
      this._lastTranscript = transcript;
      clearTimeout(this._stabilityTimer);
      this._stabilityTimer = setTimeout(() => {
        if (this.isRecording) {
          const finalText = this._accumulatedFinal + transcript;
          this._hidePreview();
          this._insertText(finalText);
          this.stop();
        }
      }, 750);
    }
  },

  _startDurationTimer() {
    this._stopDurationTimer();
    this._durationInterval = setInterval(() => {
      if (!this.isRecording || !this.previewEl) return;
      const elapsed = Math.floor((Date.now() - this._recordingStartedAt) / 1000);
      const mins = Math.floor(elapsed / 60);
      const secs = elapsed % 60;
      const timeStr = mins > 0 ? `${mins}:${String(secs).padStart(2, '0')}` : `0:${String(secs).padStart(2, '0')}`;
      const timerEl = this.previewEl.querySelector('.voice-timer');
      if (timerEl) timerEl.textContent = timeStr;
    }, 1000);
  },

  _stopDurationTimer() {
    if (this._durationInterval) {
      clearInterval(this._durationInterval);
      this._durationInterval = null;
    }
  },

  /** Start audio level meter using AnalyserNode — attaches to the active mic stream */
  _startLevelMeter(stream) {
    this._stopLevelMeter();
    try {
      this._audioContext = new (window.AudioContext || window.webkitAudioContext)();
      this._analyserSource = this._audioContext.createMediaStreamSource(stream);
      this._analyser = this._audioContext.createAnalyser();
      this._analyser.fftSize = 256;
      this._analyserSource.connect(this._analyser);
      this._drawLevelMeter();
    } catch (_e) {
      // AudioContext not available — level meter just won't show
    }
  },

  _stopLevelMeter() {
    if (this._levelAnimFrame) {
      cancelAnimationFrame(this._levelAnimFrame);
      this._levelAnimFrame = null;
    }
    if (this._analyserSource) {
      try { this._analyserSource.disconnect(); } catch (_e) { /* */ }
      this._analyserSource = null;
    }
    if (this._audioContext) {
      try { this._audioContext.close(); } catch (_e) { /* */ }
      this._audioContext = null;
    }
    this._analyser = null;
  },

  _drawLevelMeter() {
    if (!this._analyser || !this.isRecording) return;
    const dataArray = new Uint8Array(this._analyser.frequencyBinCount);
    this._analyser.getByteFrequencyData(dataArray);
    // Compute RMS level 0-1
    let sum = 0;
    for (let i = 0; i < dataArray.length; i++) sum += dataArray[i] * dataArray[i];
    const rms = Math.sqrt(sum / dataArray.length) / 255;
    // Update the level bars in the preview
    const barsEl = this.previewEl?.querySelector('.voice-level-bars');
    if (barsEl) {
      const bars = barsEl.children;
      for (let i = 0; i < bars.length; i++) {
        const threshold = (i + 1) / bars.length;
        bars[i].classList.toggle('active', rms >= threshold * 0.7);
      }
    }
    this._levelAnimFrame = requestAnimationFrame(() => this._drawLevelMeter());
  },

  _showPreview(text, provider) {
    if (!this.previewEl) {
      this.previewEl = document.createElement('div');
      this.previewEl.className = 'voice-preview';
      this.previewEl.setAttribute('aria-live', 'polite');
      document.body.appendChild(this.previewEl);
    }

    // Build the indicator structure once, then just update the text node
    if (!this.previewEl.querySelector('.voice-recording-indicator')) {
      this.previewEl.textContent = '';
      // Recording indicator: red dot + level bars + timer
      const indicator = document.createElement('span');
      indicator.className = 'voice-recording-indicator';
      indicator.innerHTML = '<span class="voice-rec-dot"></span>';
      const barsEl = document.createElement('span');
      barsEl.className = 'voice-level-bars';
      for (let i = 0; i < 5; i++) {
        const bar = document.createElement('span');
        bar.className = 'voice-level-bar';
        barsEl.appendChild(bar);
      }
      indicator.appendChild(barsEl);
      const timerEl = document.createElement('span');
      timerEl.className = 'voice-timer';
      timerEl.textContent = '0:00';
      indicator.appendChild(timerEl);
      this.previewEl.appendChild(indicator);
      // Provider badge for Deepgram
      if (provider === 'deepgram') {
        const badge = document.createElement('span');
        badge.className = 'voice-preview-badge';
        badge.textContent = 'DG';
        this.previewEl.appendChild(badge);
        this.previewEl.appendChild(document.createTextNode(' '));
      }
      // Text node for transcript
      this._previewTextNode = document.createTextNode(text || 'Listening...');
      this.previewEl.appendChild(this._previewTextNode);
    } else {
      // Just update the text content
      if (this._previewTextNode) {
        this._previewTextNode.textContent = text || 'Listening...';
      }
    }
    this.previewEl.style.display = '';
  },

  _hidePreview() {
    if (this.previewEl) {
      this.previewEl.style.display = 'none';
      this.previewEl.textContent = '';
    }
  },

  /**
   * Show the prominent fixed-position "● Listening…" badge. This is the
   * always-visible recording signal — the floating preview overlay can be
   * missed (small, near cursor), but this badge sits at the top of the
   * viewport with a pulsing red dot + elapsed timer so it's unmistakable.
   * Shows for BOTH the keydown-toggle and the button-click paths (anything
   * that flips isRecording → true via start()).
   */
  _showRecBadge() {
    try {
      if (!this._recBadgeEl) {
        const badge = document.createElement('div');
        badge.className = 'voice-rec-badge';
        badge.setAttribute('role', 'status');
        badge.setAttribute('aria-live', 'polite');
        badge.innerHTML =
          '<span class="voice-rec-badge-dot" aria-hidden="true"></span>' +
          '<span class="voice-rec-badge-text">Listening</span>' +
          '<span class="voice-rec-badge-time" aria-hidden="true">0:00</span>';
        document.body.appendChild(badge);
        this._recBadgeEl = badge;
      }
      // Force-add the visible class on a fresh frame so CSS animations
      // re-trigger if the badge was reused across recordings.
      this._recBadgeEl.classList.remove('visible');
      void this._recBadgeEl.offsetWidth; // reflow to restart animation
      this._recBadgeEl.classList.add('visible');
      this._startBadgeTimer();
    } catch (_e) {
      // DOM not ready — badge is best-effort, recording still works.
    }
  },

  _hideRecBadge() {
    if (this._recBadgeEl) {
      this._recBadgeEl.classList.remove('visible');
    }
    this._stopBadgeTimer();
  },

  _startBadgeTimer() {
    this._stopBadgeTimer();
    const startedAt = this._recordingStartedAt || Date.now();
    const update = () => {
      if (!this._recBadgeEl || !this.isRecording) {
        this._stopBadgeTimer();
        return;
      }
      const elapsed = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
      const m = Math.floor(elapsed / 60);
      const s = elapsed % 60;
      const timeEl = this._recBadgeEl.querySelector('.voice-rec-badge-time');
      if (timeEl) timeEl.textContent = `${m}:${String(s).padStart(2, '0')}`;
      this._recBadgeTimer = requestAnimationFrame(update);
    };
    this._recBadgeTimer = requestAnimationFrame(update);
  },

  _stopBadgeTimer() {
    if (this._recBadgeTimer) {
      cancelAnimationFrame(this._recBadgeTimer);
      this._recBadgeTimer = null;
    }
  },

  _updateButtons(state) {
    const isRecording = state === 'recording';
    // Desktop button
    const desktopBtn = document.getElementById('voiceInputBtn');
    if (desktopBtn) {
      desktopBtn.classList.toggle('recording', isRecording);
      desktopBtn.setAttribute('aria-pressed', String(isRecording));
      desktopBtn.setAttribute('aria-label', isRecording ? 'Stop voice input' : 'Start voice input');
      desktopBtn.title = isRecording ? 'Stop voice input (Ctrl+Shift+V)' : 'Voice input (Ctrl+Shift+V)';
    }
    // Mobile toolbar button (always visible on mobile)
    const mobileToolbarBtn = document.getElementById('voiceInputBtnMobile');
    if (mobileToolbarBtn) {
      mobileToolbarBtn.classList.toggle('recording', isRecording);
      mobileToolbarBtn.setAttribute('aria-pressed', String(isRecording));
      mobileToolbarBtn.setAttribute('aria-label', isRecording ? 'Stop voice input' : 'Start voice input');
    }
  },

  _showButtons() {
    const desktopBtn = document.getElementById('voiceInputBtn');
    if (desktopBtn) desktopBtn.style.display = '';
    const mobileToolbarBtn = document.getElementById('voiceInputBtnMobile');
    if (mobileToolbarBtn) mobileToolbarBtn.style.display = '';
  },

  /** Cleanup on SSE reconnect or page unload */
  cleanup() {
    if (this.isRecording) this.stop();
    this._hideVoiceSendBtn();
    DeepgramProvider._cleanup();
    this.recognition = null;
    this._activeProvider = null;
    this._stopDurationTimer();
    this._stopLevelMeter();
    this._hideRecBadge();
    this._stopBadgeTimer();
    // Close the chirp AudioContext so SSE reconnect doesn't leak one per cycle.
    if (this._chirpAudioCtx) {
      try { this._chirpAudioCtx.close(); } catch (_e) { /* */ }
      this._chirpAudioCtx = null;
    }
    if (this._webSpeechStream) {
      this._webSpeechStream.getTracks().forEach(t => t.stop());
      this._webSpeechStream = null;
    }
    if (this.previewEl) {
      this.previewEl.remove();
      this.previewEl = null;
    }
    // Remove the badge element itself so a reconnect starts clean.
    if (this._recBadgeEl) {
      try { this._recBadgeEl.remove(); } catch (_e) { /* */ }
      this._recBadgeEl = null;
    }
    clearTimeout(this.silenceTimeout);
    clearTimeout(this._stabilityTimer);
    this.silenceTimeout = null;
    this._stabilityTimer = null;
    this._accumulatedFinal = '';
    this._lastTranscript = '';
    this._retryCount = 0;
    this._hasReceivedResult = false;
  }
};
