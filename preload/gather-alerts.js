// Desktop alerts for Gather, injected into the page's main world.
//
// Gather only raises desktop notifications inside its official desktop app, through a private
// bridge, and never uses the web Notification API. Posing as that app would also switch on its
// custom toolbar, screen-share picker and forced-update screen, so instead this listens to the
// events Gather's own client publishes. It never changes them.
//
// The client is webpack's exported `Game` class. It is found by content while its chunk loads,
// because module ids change with every Gather release. If Gather renames it, alerts stop and
// everything else keeps working; "client found" is then missing from the logs.
//
// Logs are prefixed with "[Gather alerts]" and never include message text or names.
//
// This function is serialized by contextBridge.executeInMainWorld, so it must be self-contained.
// `notify` is a preload callback that asks the main process to show the notification.
function installGatherAlerts(initialSound, notify) {
  const KEY = Symbol.for('gather-alerts');
  if (window[KEY]) return;

  const CHUNKS = 'webpackChunkgather_browser';
  const CHANNEL_NOOK = 2;
  const ACTION_ATTACHMENT = 1;
  const ACTION_REACT = 4;
  const IGNORED_ACTIONS = [2, 3]; // edit, delete
  const SOUND_GRACE_MS = 700;

  const log = (...args) => console.log(['[Gather alerts]', ...args].join(' '));
  let soundEnabled = initialSound;
  let lastPageSound = -Infinity;

  // Each handler returns { title, body } or null. `me` is the current user's id, `from` the sender's name.
  const HANDLERS = {
    chatV2Notification(data, { me, game }) {
      if (data.senderUserId === me || IGNORED_ACTIONS.includes(data.actionType)) return null;
      const mentioned = Boolean(data.mentionedUserIds?.includes(me));
      // Nook channels are only relevant to people inside them, which the event doesn't say
      if (data.channelType === CHANNEL_NOOK && !mentioned) return null;
      const name = game.getPlayer(data.senderUserId)?.name || 'New message';
      const fallback = { [ACTION_ATTACHMENT]: 'Sent an attachment', [ACTION_REACT]: 'Reacted to a message' };
      return { title: mentioned ? `${name} mentioned you` : name, body: data.content || fallback[data.actionType] || '' };
    },
    playerChats(data, { me }) {
      if (data.senderId === me) return null;
      return { title: data.senderName || 'New message', body: data.contents };
    },
    playerWaves(data, { me, from }) {
      if (data.targetId !== me) return null;
      return { title: data.isReply ? `${from} waved back` : `${from} waved at you`, body: '' };
    },
    playerRings: (data, { from }) => ({ title: `${from} is ringing you`, body: '' }),
    playerRequestsToLead: (data, { from }) => ({ title: `${from} wants you to follow them`, body: '' }),
    playerRequestsToLeadV2: (data, { from }) => ({ title: `${from} wants you to follow them`, body: '' }),
    playerRequestsToCowork: (data, { from }) => ({ title: `${from} invited you to cowork`, body: '' }),
    playerSetsFollowTarget(data, { me, from }) {
      return data.followTarget === me ? { title: `${from} is following you`, body: '' } : null;
    },
    playerNotifies: (data) => ({ title: 'Gather', body: data.notification })
  };

  // Short two-note chime, used only when Gather itself stays silent for the event
  let ctx = null;
  function chime() {
    ctx ??= new AudioContext();
    ctx.resume().catch(() => {});
    [880, 1175].forEach((frequency, i) => {
      const start = ctx.currentTime + 0.05 + i * 0.13;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = frequency;
      gain.gain.setValueAtTime(0, start);
      gain.gain.linearRampToValueAtTime(0.2, start + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.001, start + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.4);
    });
  }

  function alertUser(type, alert) {
    notify(String(alert.title), String(alert.body || ''));
    if (!soundEnabled) return log(`${type}: notified, sound off`);
    const eventTime = performance.now();
    setTimeout(() => {
      const pagePlayed = lastPageSound > eventTime - SOUND_GRACE_MS;
      if (!pagePlayed) chime();
      log(`${type}: notified, sound=${pagePlayed ? 'Gather' : 'chime'}`);
    }, SOUND_GRACE_MS);
  }

  function onEvent(game, type, event, context) {
    const handler = Object.hasOwn(HANDLERS, type) ? HANDLERS[type] : null;
    if (!handler) return;
    const me = game.engine?.clientUid;
    const data = event?.[type];
    if (!me || !data || context?.playerId === me) return;

    const from = context?.player?.name || 'Someone';
    const alert = handler(data, { me, from, game });
    if (!alert) return;
    if (document.hasFocus()) return log(`${type}: skipped, window is focused`);
    if (game.getPlayer(me)?.status === 'DoNotDisturb') return log(`${type}: skipped, Do Not Disturb`);
    alertUser(type, alert);
  }

  function watchClient(Game) {
    const publishEvent = Game?.prototype?.publishEvent;
    if (typeof publishEvent !== 'function') return log('client has no publishEvent, alerts are unavailable');
    Game.prototype.publishEvent = function (type, event, context) {
      const result = publishEvent.apply(this, arguments);
      try {
        onEvent(this, type, event, context);
      } catch (err) {
        log(`${type}: failed: ${err}`);
      }
      return result;
    };
    log('client found');
  }

  function wrapFactories(modules) {
    for (const id of Object.keys(modules || {})) {
      const factory = modules[id];
      const source = Function.prototype.toString.call(factory);
      if (!/\.Game\s*=\s*class/.test(source) || !source.includes('subscribeToEvent')) continue;
      modules[id] = function (module, exports) {
        const result = factory.apply(this, arguments);
        try {
          watchClient(module.exports?.Game || exports.Game);
        } catch (err) {
          log(`could not watch the client: ${err}`);
        }
        return result;
      };
    }
  }

  // Webpack replaces this array's push with its own loader; see each chunk's modules before it does
  const chunks = (window[CHUNKS] ||= []);
  let currentPush = chunks.push;
  Object.defineProperty(chunks, 'push', {
    configurable: true,
    get() {
      const target = currentPush;
      return function (...items) {
        for (const item of items) {
          try {
            wrapFactories(item?.[1]);
          } catch (err) {
            log(`could not inspect a chunk: ${err}`);
          }
        }
        return target.apply(this, items);
      };
    },
    set(next) {
      currentPush = next;
    }
  });

  // Gather's sounds are plain elements with a src; voices use srcObject and don't count
  const origPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    const result = origPlay.apply(this, arguments);
    if (this instanceof HTMLAudioElement && !this.srcObject && !this.muted && !this.loop && this.volume > 0) {
      result.then(() => { lastPageSound = performance.now(); }, () => {});
    }
    return result;
  };

  Object.defineProperty(window, KEY, {
    value: {
      setSound(enabled) {
        soundEnabled = enabled;
        log(`sound ${enabled ? 'on' : 'off'}`);
      },
      test() {
        alertUser('test', { title: 'Gather', body: 'Test alert' });
      }
    }
  });
  log(`installed: sound ${soundEnabled ? 'on' : 'off'}`);
}

module.exports = { installGatherAlerts };
