// Quiet-audio boost for Gather, injected into the page's main world.
//
// Incoming audio is sent through a compressor and makeup gain, so quiet voices get louder,
// and then through a limiter that holds peaks at full scale, so the loudest audio stays as loud as before.
// Two playback paths are covered:
//   - <audio>/<video> elements playing a MediaStream (WebRTC voices): the element is silenced
//     and its stream is played through Web Audio instead, honouring the page's volume/muted values.
//     The element plays normally whenever the boost is off or our AudioContext isn't running.
//   - Web Audio graphs the page builds itself: connections to ctx.destination go through the chain.
//
// Logs are prefixed with "[Gather audio boost]"; windows/gather.js also prints them in the terminal.
//
// This function is serialized by contextBridge.executeInMainWorld, so it must be self-contained.
function installAudioBoost(initialLevel, presets) {
  const KEY = Symbol.for('gather-audio-boost');
  if (window[KEY]) return;

  const log = (...args) => console.log(['[Gather audio boost]', ...args].join(' '));

  const origConnect = AudioNode.prototype.connect;
  const origDisconnect = AudioNode.prototype.disconnect;

  let level = presets[initialLevel] ? initialLevel : 'off';
  const chains = new Map(); // AudioContext -> chain

  function wire(chain) {
    const preset = presets[level];
    origDisconnect.call(chain.input);
    origDisconnect.call(chain.compressor);
    origDisconnect.call(chain.makeup);
    origDisconnect.call(chain.limiter);

    if (!preset) {
      origConnect.call(chain.input, chain.ctx.destination);
      return;
    }

    chain.compressor.threshold.value = preset.threshold;
    chain.compressor.ratio.value = preset.ratio;
    chain.makeup.gain.value = Math.pow(10, preset.makeupDb / 20);

    origConnect.call(chain.input, chain.compressor);
    origConnect.call(chain.compressor, chain.makeup);
    origConnect.call(chain.makeup, chain.limiter);
    origConnect.call(chain.limiter, chain.ctx.destination);
  }

  function getChain(ctx) {
    let chain = chains.get(ctx);
    if (chain) return chain;

    const compressor = ctx.createDynamicsCompressor();
    compressor.knee.value = 12;
    compressor.attack.value = 0.005;
    compressor.release.value = 0.25;

    // Brick-wall style limiter: keeps the boosted signal at or below the original maximum
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -1;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.001;
    limiter.release.value = 0.05;

    chain = { ctx, input: ctx.createGain(), compressor, makeup: ctx.createGain(), limiter };
    chains.set(ctx, chain);
    wire(chain);
    log(`chain created: context=${ctx.state} sampleRate=${ctx.sampleRate} level=${level}`);
    return chain;
  }

  // Page-built Web Audio graphs: redirect connections to the destination into the boost chain
  AudioNode.prototype.connect = function (target, ...rest) {
    if (target instanceof AudioDestinationNode && target.context instanceof AudioContext) {
      origConnect.call(this, getChain(target.context).input, ...rest);
      return target;
    }
    return origConnect.call(this, target, ...rest);
  };

  AudioNode.prototype.disconnect = function (target, ...rest) {
    if (target instanceof AudioDestinationNode && chains.has(target.context)) {
      return origDisconnect.call(this, chains.get(target.context).input, ...rest);
    }
    return origDisconnect.apply(this, arguments);
  };

  // Media elements playing a MediaStream: play the stream through our own context instead
  let elementCtx = null;
  function getElementCtx() {
    if (!elementCtx || elementCtx.state === 'closed') {
      const ctx = new AudioContext();
      ctx.addEventListener('statechange', () => {
        log(`element context is now ${ctx.state}`);
        syncAll();
      });
      elementCtx = ctx;
    }
    if (elementCtx.state === 'suspended') elementCtx.resume().catch(() => {});
    return elementCtx;
  }

  const desc = (name) => Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, name);
  const srcObjectDesc = desc('srcObject');
  const volumeDesc = desc('volume');
  const mutedDesc = desc('muted');
  const routed = new WeakMap(); // element -> route
  const routes = new Set(); // { id, ref, stream, ctx, gain, sources: Map(track -> source), muted, summary }
  let nextRouteId = 1;

  function detachSources(r) {
    for (const source of r.sources.values()) origDisconnect.call(source);
    r.sources.clear();
    if (r.gain) origDisconnect.call(r.gain);
    r.gain = null;
    r.ctx = null;
  }

  // Match the Web Audio sources to the stream's current audio tracks
  function attachSources(r) {
    const tracks = r.stream.getAudioTracks();
    if (tracks.length === 0) return detachSources(r);

    const ctx = getElementCtx();
    if (r.ctx !== ctx) {
      detachSources(r);
      r.ctx = ctx;
      r.gain = ctx.createGain();
      r.gain.gain.value = 0;
      origConnect.call(r.gain, getChain(ctx).input);
    }
    for (const [track, source] of r.sources) {
      if (tracks.includes(track)) continue;
      origDisconnect.call(source);
      r.sources.delete(track);
    }
    for (const track of tracks) {
      if (r.sources.has(track)) continue;
      const source = ctx.createMediaStreamSource(new MediaStream([track]));
      origConnect.call(source, r.gain);
      r.sources.set(track, source);
    }
  }

  // Bring one element in line with its current state. The real element is silenced only while
  // our own path can be heard, so a failure here leaves normal playback instead of silence.
  function sync(el) {
    const r = routed.get(el);
    if (!r) return;

    let boosted = false;
    try {
      if (presets[level]) attachSources(r);
      else detachSources(r);
      boosted = r.sources.size > 0 && r.ctx.state === 'running';
    } catch (err) {
      log(`element #${r.id}: boost failed, playing normally: ${err}`);
      detachSources(r);
    }

    const volume = volumeDesc.get.call(el);
    if (r.gain) r.gain.gain.value = !boosted || r.muted || el.paused ? 0 : volume;
    // The element must keep playing (muted) or Chromium won't feed the remote stream into Web Audio
    mutedDesc.set.call(el, boosted || r.muted);

    const summary =
      `${boosted ? 'boosted' : 'normal playback'} tracks=${r.stream.getAudioTracks().length} ` +
      `paused=${el.paused} muted=${r.muted} volume=${volume} context=${r.ctx ? r.ctx.state : 'none'}`;
    if (summary !== r.summary) log(`element #${r.id}: ${summary}`);
    r.summary = summary;
  }

  function syncAll() {
    for (const r of routes) {
      const el = r.ref.deref();
      if (el) {
        sync(el);
      } else {
        detachSources(r);
        routes.delete(r);
      }
    }
  }

  function unroute(el) {
    const r = routed.get(el);
    if (!r) return;
    detachSources(r);
    routed.delete(el);
    routes.delete(r);
    mutedDesc.set.call(el, r.muted); // hand the page's muted value back to the real element
    log(`element #${r.id}: stream removed`);
  }

  // Listen on the element itself: these events never reach document for elements outside the DOM
  const PLAYBACK_EVENTS = ['play', 'playing', 'pause', 'ended', 'emptied'];
  const onPlaybackEvent = (e) => sync(e.currentTarget);

  function route(el, stream) {
    const r = {
      id: nextRouteId++,
      ref: new WeakRef(el),
      stream,
      ctx: null,
      gain: null,
      sources: new Map(),
      muted: mutedDesc.get.call(el),
      summary: ''
    };
    routed.set(el, r);
    routes.add(r);
    for (const type of PLAYBACK_EVENTS) el.addEventListener(type, onPlaybackEvent);
    stream.addEventListener('addtrack', syncAll);
    stream.addEventListener('removetrack', syncAll);
    sync(el);
  }

  // addtrack/removetrack events don't fire when the page itself changes the stream's tracks
  for (const name of ['addTrack', 'removeTrack']) {
    const orig = MediaStream.prototype[name];
    MediaStream.prototype[name] = function (...args) {
      const result = orig.apply(this, args);
      for (const r of routes) {
        const el = r.stream === this && r.ref.deref();
        if (el) sync(el);
      }
      return result;
    };
  }

  Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
    configurable: true,
    enumerable: srcObjectDesc.enumerable,
    get() {
      return srcObjectDesc.get.call(this);
    },
    set(value) {
      unroute(this);
      srcObjectDesc.set.call(this, value);
      if (value instanceof MediaStream) route(this, value);
    }
  });

  // While an element is routed, volume/muted act on its gain node
  Object.defineProperty(HTMLMediaElement.prototype, 'volume', {
    configurable: true,
    enumerable: volumeDesc.enumerable,
    get() {
      return volumeDesc.get.call(this);
    },
    set(value) {
      volumeDesc.set.call(this, value);
      sync(this);
    }
  });

  Object.defineProperty(HTMLMediaElement.prototype, 'muted', {
    configurable: true,
    enumerable: mutedDesc.enumerable,
    get() {
      const r = routed.get(this);
      return r ? r.muted : mutedDesc.get.call(this);
    },
    set(value) {
      const r = routed.get(this);
      if (!r) return mutedDesc.set.call(this, value);
      r.muted = Boolean(value);
      sync(this);
    }
  });

  // Follow the speaker the page picks for its media elements
  const origSetSinkId = HTMLMediaElement.prototype.setSinkId;
  if (origSetSinkId) {
    HTMLMediaElement.prototype.setSinkId = function (sinkId) {
      const result = origSetSinkId.call(this, sinkId);
      if (routed.has(this) && elementCtx && elementCtx.setSinkId) {
        elementCtx.setSinkId(sinkId).then(
          () => log('output device changed'),
          (err) => log(`changing output device failed: ${err}`)
        );
      }
      return result;
    };
  }

  // The autoplay policy can leave contexts suspended until the user interacts with the page
  const resumeAll = () => {
    for (const ctx of chains.keys()) {
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    }
  };
  window.addEventListener('pointerdown', resumeAll, true);
  window.addEventListener('keydown', resumeAll, true);

  // Peak level in dBFS over about half a second
  async function measurePeak(node) {
    const analyser = node.context.createAnalyser();
    const samples = new Float32Array(analyser.fftSize);
    let peak = 0;
    origConnect.call(node, analyser);
    for (let i = 0; i < 12; i++) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      analyser.getFloatTimeDomainData(samples);
      for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
    }
    try {
      origDisconnect.call(node, analyser);
    } catch (err) {
      // Already disconnected by a level change
    }
    return peak > 0 ? `${(20 * Math.log10(peak)).toFixed(1)}dB` : 'silent';
  }

  async function logStatus() {
    log(`status: level=${level} contexts=${chains.size} elements=${routes.size}`);
    syncAll();
    for (const r of routes) log(`status: element #${r.id}: ${r.summary}`);
    for (const [ctx, chain] of chains) {
      const output = presets[level] ? chain.limiter : chain.input;
      const [before, after] = await Promise.all([measurePeak(chain.input), measurePeak(output)]);
      log(`status: ${ctx === elementCtx ? 'element' : 'page'} context ${ctx.state}: peak in=${before} out=${after}`);
    }
  }

  Object.defineProperty(window, KEY, {
    value: {
      setLevel(next) {
        level = presets[next] ? next : 'off';
        for (const [ctx, chain] of chains) {
          if (ctx.state === 'closed') chains.delete(ctx);
          else wire(chain);
        }
        log(`level set to ${level}`);
        syncAll();
      },
      logStatus
    }
  });
  log(`installed on ${location.origin}: level=${level}`);
}

module.exports = { installAudioBoost };
