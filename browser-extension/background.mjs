import {request} from './http.mjs';
import {readHls, prepare, release, cleanOwner, renew, expire} from './media.mjs';
import {appOrigin} from './app-policy.mjs';
import {verifyProvider, verificationTimeout} from './verification.mjs';
import {hasAllWebsiteAccess, requireWebsiteAccess} from './access.mjs';

const ports = new Set();
const ACCESS_POPUP_PATH = 'popup.html?mode=access';
let websiteAccess = false;
let accessWindowId;
let openingAccessWindow;

async function findExistingAccessWindowId() {
  const accessUrl = chrome.runtime.getURL(ACCESS_POPUP_PATH);
  if (Number.isInteger(accessWindowId)) {
    try {
      const existing = await chrome.windows.get(accessWindowId);
      if (existing?.id !== undefined) return existing.id;
    } catch {
      accessWindowId = undefined;
    }
  }
  const tabs = await chrome.tabs.query({windowType: 'popup'});
  const tab = tabs.find(item => (item.url === accessUrl || item.pendingUrl === accessUrl) && Number.isInteger(item.windowId));
  if (tab) {
    accessWindowId = tab.windowId;
    return tab.windowId;
  }
  return undefined;
}

async function getCenteredPopupBounds(sourceTabId, width, height) {
  try {
    let anchor;
    if (Number.isInteger(sourceTabId)) {
      const tab = await chrome.tabs.get(sourceTabId);
      if (Number.isInteger(tab?.windowId)) anchor = await chrome.windows.get(tab.windowId);
    }
    if (!anchor) anchor = await chrome.windows.getLastFocused({windowTypes: ['normal']});
    if (anchor?.state !== 'minimized' &&
        Number.isFinite(anchor?.left) && Number.isFinite(anchor?.top) &&
        Number.isFinite(anchor?.width) && Number.isFinite(anchor?.height)) {
      return {
        left: Math.round(anchor.left + (anchor.width - width) / 2),
        top: Math.round(anchor.top + (anchor.height - height) / 2),
      };
    }
  } catch {}
  return {};
}

async function tryOpenActionPopup(sourceTabId) {
  if (typeof chrome.action?.openPopup !== 'function') return false;
  try {
    let windowId;
    if (Number.isInteger(sourceTabId)) {
      const tab = await chrome.tabs.get(sourceTabId);
      windowId = tab?.windowId;
    }
    if (!Number.isInteger(windowId)) {
      const win = await chrome.windows.getLastFocused({windowTypes: ['normal']});
      windowId = win?.id;
    }
    if (!Number.isInteger(windowId)) return false;
    await chrome.action.openPopup({windowId});
    return true;
  } catch {
    return false;
  }
}

function openAccessWindow(sourceTabId) {
  if (openingAccessWindow) return openingAccessWindow;
  openingAccessWindow = (async () => {
    // Prefer the real toolbar popup when the browser permits opening it.
    if (await tryOpenActionPopup(sourceTabId)) return {opened: true, mode: 'action-popup'};
    const existingId = await findExistingAccessWindowId();
    if (existingId !== undefined) {
      await chrome.windows.update(existingId, {focused: true});
      return {opened: true, reused: true, mode: 'window'};
    }
    const width = 392;
    const height = 620;
    const position = await getCenteredPopupBounds(sourceTabId, width, height);
    const created = await chrome.windows.create({
      url: chrome.runtime.getURL(ACCESS_POPUP_PATH),
      type: 'popup',
      width,
      height,
      ...position,
      focused: true,
    });
    accessWindowId = created?.id;
    return {opened: true, mode: 'window'};
  })().finally(() => {openingAccessWindow = undefined;});
  return openingAccessWindow;
}
async function removeLegacyAccess() {
  // Earlier builds allowed users to connect arbitrary origins. Static app-only
  // content scripts now replace those registrations; saved providers stay intact.
  const scripts = await chrome.scripting.getRegisteredContentScripts();
  const ids = scripts.filter(script => /^vega-[a-f0-9]+(?:-content)?$/.test(script.id)).map(script => script.id);
  if (ids.length) await chrome.scripting.unregisterContentScripts({ids});
  const leases = (await chrome.storage.session.get('leases')).leases || {};
  for (const lease of Object.values(leases)) if (!appOrigin(lease.origin)) await cleanOwner(lease);
}
const ready = Promise.all([
  chrome.declarativeNetRequest.updateSessionRules({removeRuleIds: [1]}),
  removeLegacyAccess(),
]).then(expire).then(syncWebsiteAccess);

async function syncWebsiteAccess() {
  websiteAccess = await hasAllWebsiteAccess();
  if (!websiteAccess) {
    for (const item of ports) item.cancel();
    const leases = (await chrome.storage.session.get('leases')).leases || {};
    for (const lease of Object.values(leases)) await cleanOwner(lease);
  }
  for (const item of ports) {
    item.post({type:'status', connected:true, websiteAccess});
    void refreshAction(item.owner.tabId);
  }
}

function isActive(tab) {
  const origin = appOrigin(tab?.url);
  return Boolean(websiteAccess && origin && [...ports].some(item => item.owner.tabId === tab.id && item.owner.origin === origin));
}
async function refreshAction(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId), active = isActive(tab);
    await chrome.action.setBadgeText({tabId, text: active ? 'ON' : ''});
    await chrome.action.setBadgeBackgroundColor({tabId, color: '#2a9e72'});
    await chrome.action.setTitle({tabId, title: active ? 'Vega · Active' : 'Vega · Inactive'});
  } catch {} // A tab may close while its port is being released.
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.url !== chrome.runtime.getURL('popup.html') || message?.type !== 'status' || !Number.isInteger(message.tabId)) return;
  void ready.then(async () => {
    const tab = await chrome.tabs.get(message.tabId);
    websiteAccess = await hasAllWebsiteAccess();
    respond({active: isActive(tab), supported: Boolean(appOrigin(tab.url)), websiteAccess});
  }).catch(() => respond({active: false, supported: false}));
  return true;
});

chrome.runtime.onConnect.addListener(port => {
  const sender = port.sender, origin = appOrigin(sender?.url);
  if (port.name !== 'vega-platform-v1' || !origin || sender.frameId !== 0 || !sender.documentId || !Number.isInteger(sender.tab?.id)) {port.disconnect(); return;}
  const owner = {tabId: sender.tab.id, documentId: sender.documentId, origin};
  const item = {port, owner}, pending = new Map(); let disconnected = false;
  const post = value => {if (!disconnected) {try {port.postMessage(value);} catch {}}};
  item.post = post;
  item.cancel = () => {for (const controller of pending.values()) controller.abort(new Error('Website access was removed.'));};
  const authorized = ready.then(async () => {
    const tab = await chrome.tabs.get(owner.tabId);
    if (appOrigin(tab.url) !== origin || disconnected) throw new Error('App document changed.');
    ports.add(item); post({type: 'status', connected: true, websiteAccess}); void refreshAction(owner.tabId);
  });
  authorized.catch(error => {post({type: 'status', connected: false, error: error.message}); port.disconnect();});
  port.onMessage.addListener(message => {
    if (message?.type === 'cancel') {pending.get(message.id)?.abort(); return;}
    if (message?.type === 'renew') {void authorized.then(() => renew(owner)).catch(() => {}); return;}
    if (!['request', 'prepare', 'hls', 'release', 'verify', 'openAccessPrompt'].includes(message?.type) || typeof message.id !== 'string' || message.id.length > 100 || pending.has(message.id)) return;
    if (pending.size >= 16) {
      post({id: message.id, error: 'Too many simultaneous Vega extension operations. Try again when another request finishes.'});
      return;
    }
    const controller = new AbortController(); pending.set(message.id, controller);
    const timeoutMs = message.type === 'verify' ? verificationTimeout(message.payload?.timeoutMs) + 1000 : message.type === 'prepare' ? 60_000 : 22_000;
    const timer = setTimeout(() => controller.abort(new Error('Host operation timed out.')), timeoutMs);
    void authorized.then(async () => {
      controller.signal.throwIfAborted();
      if (disconnected) throw new Error('Vega tab closed.');
      if (message.type === 'openAccessPrompt') {
        websiteAccess = await hasAllWebsiteAccess();
        if (websiteAccess) {
          await syncWebsiteAccess();
          return {opened: false, alreadyGranted: true};
        }
        return openAccessWindow(owner.tabId);
      }
      if (message.type !== 'release') await requireWebsiteAccess();
      if (message.type === 'request') return request(message.payload, controller.signal);
      if (message.type === 'verify') return verifyProvider(message.payload, owner, controller.signal);
      if (message.type === 'hls') return readHls(message.payload, owner, controller.signal);
      if (message.type === 'prepare') return prepare(message.payload, owner, controller.signal);
      return release(message.payload?.id, owner);
    }).then(value => post({id: message.id, value}), error => post({id: message.id, error: error.message || 'Host operation failed.'})).finally(() => {clearTimeout(timer); pending.delete(message.id);});
  });
  port.onDisconnect.addListener(() => {
    disconnected = true; ports.delete(item); for (const controller of pending.values()) controller.abort();
    void authorized.catch(() => {}).then(() => cleanOwner(owner)).catch(() => {});
    void refreshAction(owner.tabId);
  });
});
chrome.tabs.onRemoved.addListener(tabId => {void cleanOwner({tabId});});
chrome.windows.onRemoved.addListener(windowId => {if (windowId === accessWindowId) accessWindowId = undefined;});
chrome.tabs.onUpdated.addListener((tabId, change) => {if (change.status || change.url) void refreshAction(tabId);});
chrome.alarms.create('vega-media-expiry', {periodInMinutes: 1});
chrome.alarms.onAlarm.addListener(alarm => {if (alarm.name === 'vega-media-expiry') void expire();});
chrome.permissions.onAdded.addListener(() => {void ready.then(syncWebsiteAccess).catch(() => {});});
chrome.permissions.onRemoved.addListener(() => {void ready.then(syncWebsiteAccess).catch(() => {});});
chrome.runtime.onInstalled.addListener(details => {
  if (details.reason !== 'install') return;
  void ready.then(async () => {
    if (!await hasAllWebsiteAccess()) await openAccessWindow();
  }).catch(() => {});
});
