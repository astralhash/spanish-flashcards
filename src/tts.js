/* VocabES neural text-to-speech — Kokoro-82M running in the browser.
 *
 * Lazily imported from a CDN the first time an HD voice is selected:
 *   • WebGPU preferred (`fp32`, ~326 MB once) — several times faster than CPU.
 *   • Automatic WASM fallback (`q8`, ~90 MB once) when WebGPU is unavailable.
 *   • Cached by the browser for offline use; repeated words within a session
 *     replay instantly from a tiny in-memory Blob cache.
 *   • Spanish G2P uses ephone (espeak-ng WASM, Romance pack, voice "es" =
 *     Castilian) fed to the model via generate_from_ids — mirroring the
 *     official Kokoro Spanish pipeline.
 *
 * Failures degrade to silence: when an HD voice is selected, app.js stays
 * quiet rather than falling back to lower-quality system voices.
 *
 * Exposes window.NeuralTTS with:
 *   .voices                 { id -> { voice, label } }
 *   .backend()              'webgpu' | 'wasm' | '' (active backend once loaded)
 *   .speak(text, opts)      Promise; synthesizes + plays (opts: voice, rate)
 *   .stop()                 stop current playback (emits audio 'stop')
 *   .prefetch(id, cb)       download model + warm up ahead of time (cb: % 0-100)
 *   .status()               { status: idle|loading|ready|error, detail }
 *   .onStatus(fn)           subscribe to status changes
 *   .onAudio(fn)            subscribe to playback events { type: play|ended|stop, audio }
 */
'use strict';
(function () {
  var KOKORO_CDN = 'https://cdn.jsdelivr.net/npm/kokoro-js@1.2.1/+esm';
  var EPHONE_CDN = 'https://cdn.jsdelivr.net/npm/ephone@1.0.2/ephone.js';
  var KOKORO_MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';

  var VOICES = {
    'kokoro-ef_dora': {
      voice: 'ef_dora',
      label: 'Dora (female)'
    },
    'kokoro-em_alex': {
      voice: 'em_alex',
      label: 'Alex (male)'
    },
    'kokoro-em_santa': {
      voice: 'em_santa',
      label: 'Santa (male)'
    }
  };
  var DEFAULT_VOICE = 'kokoro-ef_dora';

  var seq = 0;                 /* play token: stale syntheses are never played */
  var audio = null;            /* current HTMLAudioElement */
  var blobUrl = null;
  var listeners = [];
  var audioListeners = [];     /* { type: play|ended|stop, audio } */
  var st = { status: 'idle', detail: '' };
  var chain = Promise.resolve();   /* serializes downloads/inference */
  var clipCache = new Map();       /* session LRU: "voice\0text" -> WAV Blob */
  var CLIP_CACHE_MAX = 200;
  var lastTiming = null;

  function nowMs() {
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  }

  function clipGet(key) {
    if (!clipCache.has(key)) return null;
    var b = clipCache.get(key);
    clipCache.delete(key);
    clipCache.set(key, b);
    return b;
  }
  function clipPut(key, blob) {
    if (!blob) return;
    if (clipCache.has(key)) clipCache.delete(key);
    clipCache.set(key, blob);
    while (clipCache.size > CLIP_CACHE_MAX) {
      var oldest = clipCache.keys().next();
      if (oldest.done) break;
      clipCache.delete(oldest.value);
    }
  }

  function setStatus(status, detail) {
    if (st.status === status && st.detail === detail) return;
    st = { status: status, detail: detail || '' };
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](st); } catch (e) { /* listener bug must not break us */ }
    }
  }

  function pct(p) {
    if (!p || !p.total) return null;
    return Math.min(100, Math.round((p.loaded / p.total) * 100));
  }

  function emitAudio(ev) {
    for (var i = 0; i < audioListeners.length; i++) {
      try { audioListeners[i](ev); } catch (e) { /* listener bug must not break us */ }
    }
  }

  function stop(quiet) {
    var had = !!audio;
    if (audio) { try { audio.pause(); } catch (e) {} }
    audio = null;
    if (blobUrl) { try { URL.revokeObjectURL(blobUrl); } catch (e) {} blobUrl = null; }
    if (had && !quiet) emitAudio({ type: 'stop', audio: null });
    if (!quiet) seq++;
  }

  function play(blob, rate) {
    stop(true);
    blobUrl = URL.createObjectURL(blob);
    var a = new Audio(blobUrl);
    audio = a;
    if (rate && rate > 0) {
      try { a.preservesPitch = true; } catch (e) {}
      try { a.mozPreservesPitch = true; } catch (e) {}
      a.playbackRate = Math.max(0.6, Math.min(1.4, rate));
    }
    a.addEventListener('playing', function () { if (audio === a) emitAudio({ type: 'play', audio: a }); });
    a.addEventListener('ended', function () {
      if (audio === a) {
        emitAudio({ type: 'ended', audio: a });
        stop(true);
        setStatus('ready', '');
      }
    });
    return a.play();
  }

  function enqueue(job) {
    var run = chain.then(job, job);
    chain = run.then(function () {}, function () {});
    return run;
  }

  function fail(mySeq, err) {
    if (mySeq !== seq) return null;
    console.warn('[vocabes] kokoro TTS failed:', err);
    stop();
    setStatus('error', String((err && err.message) || err));
    throw err;
  }

  /* ephone logs "Tones have been removed" via console.log — keep the console clean */
  function textToIpaQuietly(eph, text) {
    var orig = console.log, out;
    console.log = function (msg) {
      if (msg === 'Tones have been removed') return;
      return orig.apply(console, arguments);
    };
    try { out = eph.textToIpa(text); } finally { console.log = orig; }
    return String(out || '').trim();
  }

  function detectWebGpu() {
    if (typeof navigator === 'undefined' || !navigator.gpu || !navigator.gpu.requestAdapter) {
      return Promise.resolve(false);
    }
    var timeout = new Promise(function (resolve) { setTimeout(function () { resolve(false); }, 1000); });
    var probe = navigator.gpu.requestAdapter().then(function (a) { return !!a; }).catch(function () { return false; });
    return Promise.race([probe, timeout]);
  }

  var kokoro = {
    lib: null, libP: null,
    tts: null,
    backend: '',                   /* 'webgpu' | 'wasm' */
    eph: null, ephP: null,

    _loadModel: function (device, dtype) {
      var label = device === 'webgpu' ? 'GPU' : 'CPU';
      return this.lib.KokoroTTS.from_pretrained(KOKORO_MODEL, {
        dtype: dtype, device: device,
        progress_callback: function (p) {
          var percent = pct(p);
          if (percent != null) setStatus('loading', 'downloading HD voice (' + label + ')… ' + percent + '%');
        }
      });
    },

    ensure: function () {
      var self = this;
      if (this.tts) return Promise.resolve(this.tts);
      if (!this.libP) {
        setStatus('loading', 'loading Kokoro engine…');
        this.libP = import(KOKORO_CDN).then(function (m) {
          self.lib = m;
          return m;
        }).catch(function (err) {
          self.libP = null;        /* allow retrying (e.g. back online) */
          throw err;
        });
      }
      return this.libP.then(function () {
        if (self.tts) return self.tts;
        return detectWebGpu().then(function (hasGpu) {
          if (hasGpu) {
            /* WebGPU MUST use fp32 — quantized dtypes (q8/fp16) produce static/NaNs
               in ONNX Runtime Web's ConvTranspose upsampling kernels. */
            return self._loadModel('webgpu', 'fp32').then(function (t) {
              self.backend = 'webgpu';
              return t;
            }).catch(function (err) {
              console.warn('[vocabes] WebGPU load failed, falling back to WASM:', err);
              return self._loadModel('wasm', 'q8').then(function (t) {
                self.backend = 'wasm';
                return t;
              });
            });
          }
          return self._loadModel('wasm', 'q8').then(function (t) {
            self.backend = 'wasm';
            return t;
          });
        }).then(function (t) {
          self.tts = t;
          return t;
        });
      });
    },

    /* espeak-ng phonemizer (ephone), Romance pack (~0.7 MB), Castilian "es" */
    ensurePhon: function () {
      var self = this;
      if (this.eph) return Promise.resolve(this.eph);
      if (!this.ephP) {
        this.ephP = import(EPHONE_CDN).then(function (m) {
          return m.default(m.roa);
        }).then(function (e) {
          self.eph = e;
          return e;
        }).catch(function (err) {
          self.ephP = null;
          throw err;
        });
      }
      return this.ephP;
    },

    /* Spanish G2P mirroring misaki EspeakG2P ('es'): preserve punctuation,
       phonemize segments with Castilian espeak, strip tie/hyphen artifacts. */
    phonemizeEs: function (text) {
      var PUNCT = /(\s*[;:,.!?¡¿—…·–"«»“”(){}[\]]+\s*)+/g;
      text = String(text);
      var parts = [], last = 0, m;
      PUNCT.lastIndex = 0;
      while ((m = PUNCT.exec(text))) {
        if (m.index > last) parts.push({ punct: false, t: text.slice(last, m.index) });
        parts.push({ punct: true, t: m[0] });
        last = m.index + m[0].length;
      }
      if (last < text.length) parts.push({ punct: false, t: text.slice(last) });
      return this.ensurePhon().then(function (eph) {
        eph.setVoice('es');
        var out = parts.map(function (part) {
          if (part.punct || !part.t.trim()) return part.t;
          return textToIpaQuietly(eph, part.t).replace(/[.,!?;:…]+$/, '');
        }).join('').replace(/[\^-]/g, '').replace(/\s+/g, ' ').trim();
        if (out && !/[.,!?;:…]$/.test(out)) out += '.';
        return out;
      });
    },

    speak: function (text, meta, opts, mySeq) {
      var self = this;
      var t0 = nowMs();
      var key = meta.voice + '\x00' + String(text);
      var cached = clipGet(key);
      if (cached) {
        lastTiming = { text: String(text), voice: meta.voice, backend: self.backend, cache: true, ensure: 0, phon: 0, gen: 0, blob: 0, total: Math.round(nowMs() - t0) };
        if (mySeq !== seq) return null;
        return play(cached, opts.rate).then(function () {
          if (mySeq === seq && st.status !== 'error') setStatus('ready', '');
        }).catch(function (err) {
          return fail(mySeq, err);
        });
      }
      setStatus('loading', 'loading HD voice…');
      var tEnsure = 0, tPhon = 0, tGen = 0, tBlob = 0;
      var tEnsure0 = nowMs();
      var ensureP = this.ensure().then(function (tts) { tEnsure = nowMs() - tEnsure0; return tts; });
      var tPhon0 = nowMs();
      var phonP = this.phonemizeEs(text).then(function (ps) { tPhon = nowMs() - tPhon0; return ps; });
      return Promise.all([ensureP, phonP]).then(function (pair) {
        var tts = pair[0], ps = pair[1];
        if (mySeq !== seq || !ps) return null;
        setStatus('loading', 'synthesizing…');
        var tGen0 = nowMs();
        var ids = tts.tokenizer(ps, { truncation: true }).input_ids;
        return tts.generate_from_ids(ids, { voice: meta.voice, speed: 1 }).then(function (raw) {
          tGen = nowMs() - tGen0;
          return raw;
        });
      }).then(function (raw) {
        if (!raw) return null;
        var tBlob0 = nowMs();
        var blob = raw.toBlob();
        tBlob = nowMs() - tBlob0;
        clipPut(key, blob);
        lastTiming = {
          text: String(text), voice: meta.voice, backend: self.backend, cache: false,
          ensure: Math.round(tEnsure), phon: Math.round(tPhon),
          gen: Math.round(tGen), blob: Math.round(tBlob),
          total: Math.round(nowMs() - t0)
        };
        if (typeof console !== 'undefined' && console.info) {
          console.info('[vocabes] TTS "' + text + '" (' + (self.backend || '?') + '): ' +
            lastTiming.total + 'ms (ensure ' + lastTiming.ensure + ' · phon ' + lastTiming.phon +
            ' · gen ' + lastTiming.gen + ' · blob ' + lastTiming.blob + ')');
        }
        if (mySeq !== seq) return null;
        return play(blob, opts.rate);
      }).then(function () {
        if (mySeq === seq && st.status !== 'error') setStatus('ready', '');
      }).catch(function (err) {
        return fail(mySeq, err);
      });
    },

    prefetch: function (meta, cbProgress) {
      var self = this;
      return Promise.all([this.ensure(), this.phonemizeEs('Hola.')]).then(function (pair) {
        var tts = pair[0], ps = pair[1];
        setStatus('loading', 'preparing HD voice…');
        if (cbProgress) cbProgress(90);
        var ids = tts.tokenizer(ps || 'ola', { truncation: true }).input_ids;
        return tts.generate_from_ids(ids, { voice: meta.voice, speed: 1 });
      }).then(function () {
        setStatus('ready', '');
        if (cbProgress) cbProgress(100);
      }).catch(function (err) {
        console.warn('[vocabes] HD voice download failed:', err);
        setStatus('error', String((err && err.message) || err));
        throw err;
      });
    }
  };

  function speak(text, opts) {
    opts = opts || {};
    var meta = VOICES[opts.voice] || VOICES[DEFAULT_VOICE];
    var mySeq = ++seq;
    return enqueue(function () {
      if (mySeq !== seq) return null;
      return kokoro.speak(text, meta, opts, mySeq);
    });
  }

  function prefetch(voiceId, cbProgress) {
    var meta = VOICES[voiceId] || VOICES[DEFAULT_VOICE];
    return enqueue(function () {
      return kokoro.prefetch(meta, cbProgress);
    });
  }

  function benchmark(voiceId) {
    var meta = VOICES[voiceId] || VOICES[DEFAULT_VOICE];
    var SAMPLE = 'El zapato cruza la plaza al atardecer.';
    return enqueue(function () {
      setStatus('loading', 'warming up for benchmark…');
      return Promise.all([kokoro.ensure(), kokoro.phonemizeEs('Hola.'), kokoro.phonemizeEs(SAMPLE)]).then(function (triple) {
        var tts = triple[0], warmPs = triple[1], samplePs = triple[2];
        var warmIds = tts.tokenizer(warmPs || 'ola', { truncation: true }).input_ids;
        /* warm-up pass so first-call shader compile doesn't skew steady-state speed */
        return tts.generate_from_ids(warmIds, { voice: meta.voice, speed: 1 }).then(function () {
          setStatus('loading', 'benchmarking…');
          var t0 = nowMs();
          var ids = tts.tokenizer(samplePs, { truncation: true }).input_ids;
          return tts.generate_from_ids(ids, { voice: meta.voice, speed: 1 }).then(function (raw) {
            var genMs = Math.max(1, nowMs() - t0);
            var audioSec = (raw && raw.audio && raw.sampling_rate)
              ? raw.audio.length / raw.sampling_rate
              : 0;
            var xRealtime = audioSec > 0 ? audioSec / (genMs / 1000) : 0;
            setStatus('ready', '');
            return {
              backend: kokoro.backend,
              genMs: Math.round(genMs),
              audioSec: audioSec,
              xRealtime: xRealtime
            };
          });
        });
      }).catch(function (err) {
        setStatus('error', String((err && err.message) || err));
        throw err;
      });
    });
  }

  /* Silent WebGPU-only prefetch of a single upcoming clip into the session
     clipCache. Never touches status, seq, audio, or the orb. */
  function prefetchClip(text, opts) {
    if (!text || kokoro.backend !== 'webgpu' || !kokoro.tts) return;
    opts = opts || {};
    var meta = VOICES[opts.voice] || VOICES[DEFAULT_VOICE];
    var key = meta.voice + '\x00' + String(text);
    if (clipCache.has(key)) return;
    enqueue(function () {
      if (clipCache.has(key) || kokoro.backend !== 'webgpu' || !kokoro.tts) return null;
      return kokoro.phonemizeEs(text).then(function (ps) {
        if (!ps || clipCache.has(key)) return null;
        var ids = kokoro.tts.tokenizer(ps, { truncation: true }).input_ids;
        return kokoro.tts.generate_from_ids(ids, { voice: meta.voice, speed: 1 });
      }).then(function (raw) {
        if (raw) clipPut(key, raw.toBlob());
      }).catch(function () { /* best-effort */ });
    });
  }

  window.NeuralTTS = {
    voices: VOICES,
    backend: function () { return kokoro.backend; },
    lastTiming: function () { return lastTiming; },
    benchmark: benchmark,
    prefetchClip: prefetchClip,
    speak: speak,
    stop: stop,
    prefetch: prefetch,
    status: function () { return st; },
    onStatus: function (fn) {
      listeners.push(fn);
      try { fn(st); } catch (e) {}
      return function () {
        var i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
    onAudio: function (fn) {
      audioListeners.push(fn);
      return function () {
        var i = audioListeners.indexOf(fn);
        if (i >= 0) audioListeners.splice(i, 1);
      };
    }
  };
})();
