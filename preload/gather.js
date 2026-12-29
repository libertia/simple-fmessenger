// Preload for the Gather window.
// Kept separate from the Messenger preload so Messenger's title watcher
// (badge + "New Message" notifications) doesn't run on Gather.
// Gather has no desktop notifications in a browser, so gather-alerts.js adds them.
const { contextBridge, ipcRenderer } = require('electron');
const { installAudioBoost } = require('./gather-audio-boost');
const { installGatherAlerts } = require('./gather-alerts');

// Install the quiet-audio boost before Gather's scripts run (see preload/gather-audio-boost.js)
const { level, presets } = ipcRenderer.sendSync('gather-audio-boost:get');
contextBridge.executeInMainWorld({ func: installAudioBoost, args: [level, presets] });

// Desktop alerts must also hook in before Gather's scripts run (see preload/gather-alerts.js)
contextBridge.executeInMainWorld({
  func: installGatherAlerts,
  args: [ipcRenderer.sendSync('gather-alerts:get-sound'), (title, body) => ipcRenderer.send('gather-alerts:notify', { title, body })]
});

ipcRenderer.on('gather-alerts:set-sound', (event, enabled) => {
  contextBridge.executeInMainWorld({
    func: (next) => window[Symbol.for('gather-alerts')]?.setSound(next),
    args: [enabled]
  });
});

ipcRenderer.on('gather-alerts:test', () => {
  contextBridge.executeInMainWorld({
    func: () => window[Symbol.for('gather-alerts')]?.test()
  });
});

ipcRenderer.on('gather-audio-boost:set', (event, nextLevel) => {
  contextBridge.executeInMainWorld({
    func: (next) => window[Symbol.for('gather-audio-boost')]?.setLevel(next),
    args: [nextLevel]
  });
});

ipcRenderer.on('gather-audio-boost:log-status', () => {
  contextBridge.executeInMainWorld({
    func: () => { window[Symbol.for('gather-audio-boost')]?.logStatus(); }
  });
});
