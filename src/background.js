/**
 * Tab Suspender - Background Service Worker
 * Simplified, bulletproof version
 */

console.log('Tab Suspender: Background starting...');

// ============================================================================
// CONFIGURATION
// ============================================================================

const DEFAULT_CONFIG = {
    suspensionTimeout: 30,
    autoUnsuspendOnFocus: true,
    suspendPinnedTabs: false,
    whitelistedDomains: ['mail.google.com', 'calendar.google.com', 'docs.google.com'],
    neverSuspendAudio: true,
    neverSuspendActiveTab: true,

    // Focus Mode - keep at most N tabs open at a time, evicting the oldest first
    focusMode: false,
    focusModeMaxTabs: 5,
    focusModeAction: 'suspend', // 'suspend' | 'close'
    focusModeScope: 'window',   // 'window' | 'global'
    focusModeNotify: true
};

let config = { ...DEFAULT_CONFIG };

// ============================================================================
// STATE
// ============================================================================

const tabTimers = new Map();
const tabLastActivity = new Map();

// Focus Mode bookkeeping: the FIFO queue of open (unsuspended) tabs.
// Lower sequence number = joined the queue earlier = evicted first.
const tabOpenSequence = new Map();
const suspendedTabIds = new Set();
let openSequenceCounter = 0;
let focusEnforceTimer = null;
let focusEnforceRunning = false;
let focusPausedUntil = 0;

// ============================================================================
// INITIALIZATION
// ============================================================================

chrome.runtime.onInstalled.addListener(async (details) => {
    console.log('Tab Suspender installed:', details.reason);

    await loadSettings();
    createContextMenus();

    if (details.reason === 'install') {
        chrome.tabs.create({ url: chrome.runtime.getURL('onboarding.html') });
        await chrome.storage.local.set({
            memoryStats: { totalSaved: 0, tabsSuspended: 0, history: [] },
            installDate: Date.now()
        });
    }

    startMonitoring();
});

chrome.runtime.onStartup.addListener(async () => {
    console.log('Tab Suspender starting up');
    await loadSettings();
    startMonitoring();
    updateBadge();
});

// ============================================================================
// SETTINGS
// ============================================================================

async function loadSettings() {
    try {
        const result = await chrome.storage.sync.get('tabSuspenderSettings');
        if (result.tabSuspenderSettings) {
            config = { ...DEFAULT_CONFIG, ...result.tabSuspenderSettings };
        }
    } catch (error) {
        console.error('Failed to load settings:', error);
    }
}

async function saveSettings() {
    try {
        await chrome.storage.sync.set({ tabSuspenderSettings: config });
    } catch (error) {
        console.error('Failed to save settings:', error);
    }
}

// ============================================================================
// CONTEXT MENUS
// ============================================================================

function createContextMenus() {
    try {
        chrome.contextMenus.removeAll(() => {
            chrome.contextMenus.create({
                id: 'suspendTab',
                title: 'Suspend this tab',
                contexts: ['page']
            });

            chrome.contextMenus.create({
                id: 'suspendOthers',
                title: 'Suspend other tabs',
                contexts: ['page']
            });

            chrome.contextMenus.create({
                id: 'whitelistSite',
                title: 'Never suspend this site',
                contexts: ['page']
            });

            chrome.contextMenus.create({
                id: 'restoreAll',
                title: 'Restore all tabs',
                contexts: ['page']
            });

            chrome.contextMenus.create({
                id: 'toggleFocusMode',
                title: 'Focus Mode (tab limit)',
                type: 'checkbox',
                checked: config.focusMode === true,
                contexts: ['page']
            });
        });
    } catch (error) {
        console.error('Failed to create context menus:', error);
    }
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    try {
        switch (info.menuItemId) {
            case 'suspendTab':
                await suspendTab(tab.id);
                break;
            case 'suspendOthers':
                await suspendAllExcept(tab.id);
                break;
            case 'whitelistSite':
                await whitelistCurrentSite(tab);
                break;
            case 'restoreAll':
                await restoreAllTabs();
                break;
            case 'toggleFocusMode':
                await setFocusMode(info.checked === true);
                break;
        }
    } catch (error) {
        console.error('Context menu action failed:', error);
    }
});

// ============================================================================
// KEYBOARD SHORTCUTS
// ============================================================================

chrome.commands.onCommand.addListener(async (command) => {
    try {
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });

        switch (command) {
            case 'suspend_current':
                if (activeTab) await suspendTab(activeTab.id);
                break;
            case 'suspend_others':
                if (activeTab) await suspendAllExcept(activeTab.id);
                break;
            case 'restore_all':
                await restoreAllTabs();
                break;
            case 'whitelist_site':
                if (activeTab) await whitelistCurrentSite(activeTab);
                break;
            case 'toggle_focus':
                await setFocusMode(!config.focusMode);
                break;
        }
    } catch (error) {
        console.error('Command failed:', error);
    }
});

// ============================================================================
// TAB MONITORING  
// ============================================================================

function startMonitoring() {
    try {
        seedTabOrder();
        chrome.tabs.query({}, (tabs) => {
            tabs.forEach(tab => {
                if (!isInternalPage(tab.url) && !isSuspendedPage(tab.url)) {
                    startTabTimer(tab.id);
                }
            });
        });
    } catch (error) {
        console.error('Failed to start monitoring:', error);
    }
}

function startTabTimer(tabId) {
    clearTabTimer(tabId);

    const timeoutMs = config.suspensionTimeout * 60 * 1000;

    const timerId = setTimeout(async () => {
        try {
            const canSuspend = await shouldSuspendTab(tabId);
            if (canSuspend) {
                await suspendTab(tabId);
            }
        } catch (error) {
            console.error('Auto-suspend failed:', error);
        }
    }, timeoutMs);

    tabTimers.set(tabId, timerId);
    tabLastActivity.set(tabId, Date.now());
}

function clearTabTimer(tabId) {
    const timerId = tabTimers.get(tabId);
    if (timerId) {
        clearTimeout(timerId);
        tabTimers.delete(tabId);
    }
}

function resetTabTimer(tabId) {
    tabLastActivity.set(tabId, Date.now());
    startTabTimer(tabId);
}

// ============================================================================
// TAB EVENT LISTENERS
// ============================================================================

chrome.tabs.onActivated.addListener(async (activeInfo) => {
    try {
        resetTabTimer(activeInfo.tabId);

        // The tab we just left is no longer protected as "active", so it may
        // now be the oldest evictable tab in the queue.
        scheduleFocusEnforcement();

        if (config.autoUnsuspendOnFocus) {
            const tab = await chrome.tabs.get(activeInfo.tabId);
            if (isSuspendedPage(tab.url)) {
                await restoreTab(activeInfo.tabId);
            }
        }
    } catch (error) {
        console.error('Tab activation handler failed:', error);
    }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.url !== undefined || changeInfo.status === 'complete') {
        trackSuspensionState(tabId, tab.url);
    }

    if (changeInfo.status === 'complete' && !isInternalPage(tab.url)) {
        resetTabTimer(tabId);
        scheduleFocusEnforcement();
    }
});

chrome.tabs.onRemoved.addListener((tabId) => {
    clearTabTimer(tabId);
    tabLastActivity.delete(tabId);
    forgetTabOrder(tabId);
});

chrome.tabs.onCreated.addListener((tab) => {
    touchTabOrder(tab.id);

    if (!isInternalPage(tab.url)) {
        startTabTimer(tab.id);
    }

    scheduleFocusEnforcement();
});

// ============================================================================
// MESSAGE HANDLING
// ============================================================================

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    handleMessage(message, sender)
        .then(sendResponse)
        .catch(error => {
            console.error('Message handling error:', error);
            sendResponse({ error: error.message });
        });
    return true;
});

async function handleMessage(message, sender) {
    console.log('Received message:', message.type);

    switch (message.type) {
        case 'TAB_ACTIVITY':
            if (sender.tab) resetTabTimer(sender.tab.id);
            return { success: true };

        case 'FORM_STATUS':
            return { success: true };

        case 'CONTENT_SCRIPT_READY':
            return { success: true };

        case 'SUSPEND_TAB':
            await suspendTab(message.tabId);
            return { success: true };

        case 'RESTORE_TAB':
            await restoreTab(message.tabId);
            return { success: true };

        case 'SUSPEND_ALL':
            const suspended = await suspendAllInactive();
            return { success: true, count: suspended };

        case 'RESTORE_ALL':
            const restored = await restoreAllTabs();
            return { success: true, count: restored };

        case 'GET_TAB_LIST':
            return await getTabList();

        case 'GET_STATS':
            return await getStats();

        case 'GET_SETTINGS':
            return { settings: config };

        case 'SAVE_SETTINGS': {
            const wasFocusEnabled = config.focusMode === true;
            config = { ...config, ...message.settings };
            await saveSettings();
            await applyFocusModeChange(wasFocusEnabled);
            return { success: true };
        }

        case 'GET_FOCUS_STATE':
            return await getFocusState();

        case 'SET_FOCUS_MODE':
            await setFocusMode(message.enabled);
            return { success: true, ...(await getFocusState()) };

        case 'ENFORCE_FOCUS_MODE': {
            const evictedCount = await enforceFocusMode();
            return { success: true, count: evictedCount };
        }

        case 'WHITELIST_DOMAIN':
            await addToWhitelist(message.domain);
            return { success: true };

        case 'REMOVE_WHITELIST':
            await removeFromWhitelist(message.domain);
            return { success: true };

        default:
            return { error: 'Unknown message type' };
    }
}

// ============================================================================
// SUSPENSION LOGIC
// ============================================================================

async function shouldSuspendTab(tabId) {
    try {
        const tab = await chrome.tabs.get(tabId);

        if (isInternalPage(tab.url)) return false;
        if (isSuspendedPage(tab.url)) return false;
        if (config.neverSuspendActiveTab && tab.active) return false;
        if (!config.suspendPinnedTabs && tab.pinned) return false;
        if (config.neverSuspendAudio && tab.audible) return false;
        if (isWhitelisted(tab.url)) return false;

        return true;
    } catch (error) {
        console.error('shouldSuspendTab error:', error);
        return false;
    }
}

async function suspendTab(tabId) {
    try {
        const canSuspend = await shouldSuspendTab(tabId);
        if (!canSuspend) return false;

        const tab = await chrome.tabs.get(tabId);

        const params = new URLSearchParams({
            url: tab.url,
            title: tab.title || 'Suspended Tab',
            favicon: encodeURIComponent(tab.favIconUrl || ''),
            time: Date.now().toString()
        });

        const suspendedUrl = chrome.runtime.getURL(`suspended.html?${params.toString()}`);
        await chrome.tabs.update(tabId, { url: suspendedUrl });
        suspendedTabIds.add(tabId);

        await updateMemoryStats(tab.url);
        clearTabTimer(tabId);
        updateBadge();

        return true;
    } catch (error) {
        console.error('Failed to suspend tab:', error);
        return false;
    }
}

async function restoreTab(tabId) {
    try {
        const tab = await chrome.tabs.get(tabId);

        if (!isSuspendedPage(tab.url)) {
            await chrome.tabs.reload(tabId);
            return true;
        }

        const url = new URL(tab.url);
        const originalUrl = url.searchParams.get('url');

        if (!originalUrl) return false;

        await chrome.tabs.update(tabId, { url: originalUrl });

        // A restored tab rejoins the FIFO queue at the back, so it is not the
        // first thing Focus Mode evicts again.
        suspendedTabIds.delete(tabId);
        touchTabOrder(tabId);

        startTabTimer(tabId);
        updateBadge();

        return true;
    } catch (error) {
        console.error('Failed to restore tab:', error);
        return false;
    }
}

async function suspendAllInactive(exceptTabId = null) {
    const tabs = await chrome.tabs.query({});
    let count = 0;

    for (const tab of tabs) {
        if (tab.id !== exceptTabId && !tab.active) {
            const success = await suspendTab(tab.id);
            if (success) count++;
        }
    }

    return count;
}

async function suspendAllExcept(tabId) {
    return suspendAllInactive(tabId);
}

async function restoreAllTabs() {
    const tabs = await chrome.tabs.query({});
    let count = 0;

    for (const tab of tabs) {
        if (isSuspendedPage(tab.url)) {
            const success = await restoreTab(tab.id);
            if (success) count++;
        }
    }

    return count;
}

// ============================================================================
// FOCUS MODE (FIFO tab limit)
// ============================================================================

function touchTabOrder(tabId) {
    openSequenceCounter += 1;
    tabOpenSequence.set(tabId, openSequenceCounter);
}

function forgetTabOrder(tabId) {
    tabOpenSequence.delete(tabId);
    suspendedTabIds.delete(tabId);
}

function getTabOrder(tabId) {
    if (!tabOpenSequence.has(tabId)) touchTabOrder(tabId);
    return tabOpenSequence.get(tabId);
}

/**
 * Rebuild the FIFO queue after a service worker restart. Chrome hands out tab
 * ids in ascending creation order, so sorting by id restores the original
 * open order closely enough.
 */
async function seedTabOrder() {
    try {
        const tabs = await chrome.tabs.query({});

        tabs.sort((a, b) => a.id - b.id).forEach(tab => {
            if (!tabOpenSequence.has(tab.id)) touchTabOrder(tab.id);
            if (isSuspendedPage(tab.url)) suspendedTabIds.add(tab.id);
        });
    } catch (error) {
        console.error('Failed to seed tab order:', error);
    }
}

function trackSuspensionState(tabId, url) {
    if (isSuspendedPage(url)) {
        suspendedTabIds.add(tabId);
    } else if (suspendedTabIds.delete(tabId)) {
        // Restored from the suspended page (click, keypress, back button):
        // the tab rejoins the queue at the back.
        touchTabOrder(tabId);
    }
}

function getFocusLimit() {
    const limit = parseInt(config.focusModeMaxTabs, 10);
    return Number.isFinite(limit) && limit > 0 ? limit : 1;
}

/**
 * Tabs that occupy a slot: real, loaded, unsuspended pages that Focus Mode
 * could evict. Excluded tabs (pinned, playing audio, whitelisted) can never be
 * evicted, so they don't count either - otherwise they would fill the window
 * and force out every regular tab the moment you switch away from it.
 */
function countsTowardFocusLimit(tab) {
    if (isInternalPage(tab.url)) return false;
    if (isSuspendedPage(tab.url)) return false;
    if (!config.suspendPinnedTabs && tab.pinned) return false;
    if (config.neverSuspendAudio && tab.audible) return false;
    if (isWhitelisted(tab.url)) return false;
    return true;
}

/** Tabs that occupy a slot but may never be evicted to free one. */
function isFocusExempt(tab) {
    return tab.active === true; // never evict what the user is looking at
}

function scheduleFocusEnforcement(delay = 250) {
    if (!config.focusMode) return;

    if (focusEnforceTimer) clearTimeout(focusEnforceTimer);
    focusEnforceTimer = setTimeout(() => {
        focusEnforceTimer = null;
        enforceFocusMode().catch(error => console.error('Focus mode enforcement failed:', error));
    }, delay);
}

/**
 * Keep at most `focusModeMaxTabs` tabs open per scope. Anything above the
 * limit is evicted oldest-first (FIFO).
 */
async function enforceFocusMode() {
    if (!config.focusMode || focusEnforceRunning) return 0;
    if (Date.now() < focusPausedUntil) return 0;

    focusEnforceRunning = true;

    try {
        const limit = getFocusLimit();
        const tabs = await chrome.tabs.query({});
        const groups = new Map();

        for (const tab of tabs) {
            if (!countsTowardFocusLimit(tab)) continue;

            const key = config.focusModeScope === 'global' ? 'all' : tab.windowId;
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(tab);
        }

        const doomed = [];

        for (const group of groups.values()) {
            const overflow = group.length - limit;
            if (overflow <= 0) continue;

            // Front of the queue leaves first; protected tabs keep their slot.
            const candidates = group
                .filter(tab => !isFocusExempt(tab))
                .sort((a, b) => getTabOrder(a.id) - getTabOrder(b.id));

            doomed.push(...candidates.slice(0, overflow));
        }

        const evicted = [];

        for (const tab of doomed) {
            const success = await evictTab(tab);
            if (success) evicted.push(tab);
        }

        if (evicted.length > 0) {
            notifyFocusEviction(evicted);
            await updateBadge();
        }

        return evicted.length;
    } catch (error) {
        console.error('Focus mode enforcement failed:', error);
        return 0;
    } finally {
        focusEnforceRunning = false;
    }
}

async function evictTab(tab) {
    if (config.focusModeAction === 'close') {
        try {
            await chrome.tabs.remove(tab.id);
            forgetTabOrder(tab.id);
            return true;
        } catch (error) {
            console.error('Focus mode: failed to close tab:', error);
            return false;
        }
    }

    return suspendTab(tab.id);
}

/**
 * Closing is destructive, so every batch Focus Mode closes is kept around and
 * can be reopened from the notification it produced.
 */
async function rememberClosedTabs(notificationId, tabs) {
    try {
        const result = await chrome.storage.local.get('focusClosedBatches');
        const batches = result.focusClosedBatches || {};

        batches[notificationId] = tabs.map(tab => ({
            url: tab.url,
            title: tab.title || '',
            windowId: tab.windowId,
            closedAt: Date.now()
        }));

        // Keep only the ten most recent batches.
        const ids = Object.keys(batches);
        if (ids.length > 10) {
            ids.sort((a, b) => (batches[a][0]?.closedAt || 0) - (batches[b][0]?.closedAt || 0));
            ids.slice(0, ids.length - 10).forEach(id => delete batches[id]);
        }

        await chrome.storage.local.set({ focusClosedBatches: batches });
    } catch (error) {
        console.error('Failed to remember closed tabs:', error);
    }
}

async function reopenClosedBatch(notificationId) {
    try {
        const result = await chrome.storage.local.get('focusClosedBatches');
        const batches = result.focusClosedBatches || {};
        const batch = batches[notificationId];

        if (!batch || batch.length === 0) return 0;

        // Give the user a moment with the tabs they just asked back.
        focusPausedUntil = Date.now() + 10000;

        for (const entry of batch) {
            if (!entry.url || isInternalPage(entry.url)) continue;
            await chrome.tabs.create({ url: entry.url, active: false });
        }

        delete batches[notificationId];
        await chrome.storage.local.set({ focusClosedBatches: batches });

        return batch.length;
    } catch (error) {
        console.error('Failed to reopen closed tabs:', error);
        return 0;
    }
}

function notifyFocusEviction(tabs) {
    const closing = config.focusModeAction === 'close';
    const notificationId = `focus-mode-${Date.now()}`;

    if (closing) {
        rememberClosedTabs(notificationId, tabs);
    }

    if (!config.focusModeNotify) return;

    const subject = tabs.length === 1
        ? `"${(tabs[0].title || 'Untitled').slice(0, 60)}"`
        : `${tabs.length} tabs`;

    try {
        chrome.notifications.create(notificationId, {
            type: 'basic',
            iconUrl: chrome.runtime.getURL('icons/icon48.png'),
            title: 'Focus Mode',
            message: `${subject} ${closing ? 'closed' : 'suspended'} to keep ${getFocusLimit()} tabs open.`,
            buttons: closing ? [{ title: 'Reopen' }] : undefined
        });
    } catch (error) {
        console.error('Focus mode notification failed:', error);
    }
}

chrome.notifications.onButtonClicked.addListener(async (notificationId, buttonIndex) => {
    if (!notificationId.startsWith('focus-mode-') || buttonIndex !== 0) return;

    try {
        await reopenClosedBatch(notificationId);
        chrome.notifications.clear(notificationId);
    } catch (error) {
        console.error('Failed to handle notification button:', error);
    }
});

async function setFocusMode(enabled) {
    const wasEnabled = config.focusMode === true;

    config.focusMode = enabled === true;
    await saveSettings();
    await applyFocusModeChange(wasEnabled);

    return config.focusMode;
}

async function applyFocusModeChange(wasEnabled) {
    const isEnabled = config.focusMode === true;

    if (isEnabled && !wasEnabled) {
        await chrome.storage.local.set({ focusSessionStart: Date.now() });
        await seedTabOrder();
    } else if (!isEnabled && wasEnabled) {
        await recordFocusSession();
    }

    updateFocusContextMenu();

    if (isEnabled) await enforceFocusMode();

    await updateBadge();
}

async function recordFocusSession() {
    try {
        const { focusSessionStart } = await chrome.storage.local.get('focusSessionStart');
        if (!focusSessionStart) return;

        await chrome.storage.local.remove('focusSessionStart');

        const duration = Date.now() - focusSessionStart;
        if (duration < 60 * 1000) return; // ignore accidental on/off flicks

        const result = await chrome.storage.local.get('focusSessions');
        const sessions = result.focusSessions || [];

        sessions.push({ timestamp: Date.now(), duration });

        if (sessions.length > 500) {
            sessions.splice(0, sessions.length - 500);
        }

        await chrome.storage.local.set({ focusSessions: sessions });
    } catch (error) {
        console.error('Failed to record focus session:', error);
    }
}

function updateFocusContextMenu() {
    try {
        chrome.contextMenus.update('toggleFocusMode', { checked: config.focusMode === true }, () => {
            // The menu may not exist yet on a cold service worker start.
            void chrome.runtime.lastError;
        });
    } catch (error) {
        console.error('Failed to update focus context menu:', error);
    }
}

async function getFocusState() {
    const state = {
        enabled: config.focusMode === true,
        limit: getFocusLimit(),
        action: config.focusModeAction || 'suspend',
        scope: config.focusModeScope || 'window',
        count: 0
    };

    try {
        let tabs;

        if (state.scope === 'global') {
            tabs = await chrome.tabs.query({});
        } else {
            const win = await chrome.windows.getLastFocused({ populate: false });
            tabs = await chrome.tabs.query({ windowId: win.id });
        }

        state.count = tabs.filter(countsTowardFocusLimit).length;
    } catch (error) {
        console.error('Failed to read focus state:', error);
    }

    return state;
}

// ============================================================================
// WHITELIST
// ============================================================================

function isWhitelisted(url) {
    try {
        const urlObj = new URL(url);
        return config.whitelistedDomains.some(d => urlObj.hostname.includes(d));
    } catch {
        return false;
    }
}

async function addToWhitelist(domain) {
    if (!config.whitelistedDomains.includes(domain)) {
        config.whitelistedDomains.push(domain);
        await saveSettings();
    }
}

async function removeFromWhitelist(domain) {
    config.whitelistedDomains = config.whitelistedDomains.filter(d => d !== domain);
    await saveSettings();
}

async function whitelistCurrentSite(tab) {
    try {
        const url = new URL(tab.url);
        await addToWhitelist(url.hostname);
    } catch (error) {
        console.error('Failed to whitelist site:', error);
    }
}

// ============================================================================
// HELPERS
// ============================================================================

function isInternalPage(url) {
    if (!url) return true;
    return url.startsWith('chrome://') ||
        url.startsWith('chrome-extension://') ||
        url.startsWith('edge://') ||
        url.startsWith('about:');
}

function isSuspendedPage(url) {
    if (!url) return false;
    return url.includes('suspended.html');
}

// ============================================================================
// STATS
// ============================================================================

async function updateMemoryStats(url) {
    try {
        const result = await chrome.storage.local.get('memoryStats');
        const stats = result.memoryStats || { totalSaved: 0, tabsSuspended: 0, history: [] };

        const estimatedMemory = 50 * 1024 * 1024; // 50MB

        stats.totalSaved += estimatedMemory;
        stats.tabsSuspended++;
        stats.history.push({
            timestamp: Date.now(),
            url,
            memorySaved: estimatedMemory
        });

        if (stats.history.length > 500) {
            stats.history = stats.history.slice(-500);
        }

        await chrome.storage.local.set({ memoryStats: stats });
    } catch (error) {
        console.error('Failed to update memory stats:', error);
    }
}

async function getStats() {
    try {
        const result = await chrome.storage.local.get('memoryStats');
        const stats = result.memoryStats || { totalSaved: 0, tabsSuspended: 0, history: [] };

        const today = new Date().toDateString();
        const todaySaved = stats.history
            .filter(h => new Date(h.timestamp).toDateString() === today)
            .reduce((sum, h) => sum + h.memorySaved, 0);

        const allTabs = await chrome.tabs.query({});
        const suspendedCount = allTabs.filter(t => isSuspendedPage(t.url)).length;

        return {
            totalSaved: stats.totalSaved,
            todaySaved,
            tabsSuspended: suspendedCount,
            totalTabs: allTabs.length,
            activeTabs: allTabs.length - suspendedCount,
            lifetimeTabsSuspended: stats.tabsSuspended
        };
    } catch (error) {
        console.error('Failed to get stats:', error);
        return { error: error.message };
    }
}

async function getTabList() {
    try {
        const windows = await chrome.windows.getAll({ populate: true });

        return windows.map(win => ({
            id: win.id,
            focused: win.focused,
            tabs: win.tabs.map(tab => ({
                id: tab.id,
                windowId: tab.windowId,
                url: tab.url || '',
                title: tab.title || 'Untitled',
                favIconUrl: tab.favIconUrl || '',
                active: tab.active,
                pinned: tab.pinned,
                audible: tab.audible,
                status: isSuspendedPage(tab.url) ? 'suspended' : (tab.active ? 'active' : 'idle'),
                lastActivity: tabLastActivity.get(tab.id) || Date.now()
            }))
        }));
    } catch (error) {
        console.error('Failed to get tab list:', error);
        return [];
    }
}

// ============================================================================
// BADGE
// ============================================================================

async function updateBadge() {
    try {
        if (config.focusMode) {
            // In Focus Mode the badge shows how full the tab budget is.
            const { count, limit } = await getFocusState();

            await chrome.action.setBadgeText({ text: `${count}/${limit}` });
            await chrome.action.setBadgeBackgroundColor({
                color: count >= limit ? '#eab308' : '#22c55e'
            });
            return;
        }

        const tabs = await chrome.tabs.query({});
        const suspendedCount = tabs.filter(t => isSuspendedPage(t.url)).length;

        await chrome.action.setBadgeText({
            text: suspendedCount > 0 ? String(suspendedCount) : ''
        });

        await chrome.action.setBadgeBackgroundColor({ color: '#7C3BED' });
    } catch (error) {
        console.error('Failed to update badge:', error);
    }
}

// ============================================================================
// STARTUP
// ============================================================================

(async () => {
    try {
        await loadSettings();
        startMonitoring();
        updateBadge();
        updateFocusContextMenu();
        scheduleFocusEnforcement(1000);
        console.log('Tab Suspender: Background initialized successfully');
    } catch (error) {
        console.error('Tab Suspender: Initialization failed:', error);
    }
})();
