// background.js

var SCRAPER_STATE_KEY = "linkedin_scraper_state";
var MAX_POSTS_PER_PAGE = 30;
var MAX_LOGS = 160;
var NAVIGATION_TIMEOUT_MS = 45000;
var SCRAPE_TIMEOUT_MS = 240000;
var FULL_SCRAPE_TIMEOUT_MS = 600000;
var LIMITED_SCRAPE_RUNTIME_MS = 165000;
var FULL_SCRAPE_RUNTIME_MS = 540000;
var isProcessingQueue = false;
var PERFORMANCE_RULE_IDS = [9101, 9102, 9103];

var DEFAULT_SETTINGS = {
  scrapeMode: "limit",
  postLimit: 30,
  delaySeconds: 2,
  retryCount: 1,
  performanceMode: false,
};

var DEFAULT_STATE = {
  running: false,
  activeId: null,
  activeRunId: null,
  scraperTabId: null,
  status: "Idle",
  settings: DEFAULT_SETTINGS,
  items: [],
  logs: [],
  updatedAt: null,
};

chrome.runtime.onInstalled.addListener(() => {
  ensureState();
});

chrome.runtime.onStartup.addListener(() => {
  resumeIfNeeded();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "linkedin-scraper-resume") {
    resumeIfNeeded();
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message)
    .then((response) => sendResponse(response))
    .catch((err) => sendResponse({ ok: false, error: getErrorMessage(err) }));
  return true;
});

async function handleMessage(message) {
  switch (message.action) {
    case "GET_STATE":
      return { ok: true, state: await getState() };
    case "SAVE_SETTINGS":
      return saveSettings(message.settings || {});
    case "ADD_PROFILES":
      return addProfiles(message.text || "");
    case "START_SCRAPER":
      return startScraper();
    case "PAUSE_SCRAPER":
      return pauseScraper();
    case "CLEAR_COMPLETED":
      return clearCompleted();
    case "CLEAR_ALL":
      return clearAll();
    case "RETRY_FAILED":
      return retryFailed();
    case "REMOVE_ITEM":
      return removeItem(message.id);
    case "REQUEUE_ITEM":
      return requeueItem(message.id);
    case "CLEAR_LOGS":
      return clearLogs();
    case "RESET_EXTENSION":
      return resetExtension();
    case "scrapeHeartbeat":
    case "heartbeat":
      await recordHeartbeat(message);
      return { ok: true };
    default:
      return { ok: false, error: "Unknown action." };
  }
}

async function ensureState() {
  var state = await getState();
  await saveState(state);
  await applyPerformanceMode(false);
}

async function getState() {
  var data = await storageGet(SCRAPER_STATE_KEY);
  var state = data[SCRAPER_STATE_KEY];
  if (!state || typeof state !== "object") {
    return cloneState(DEFAULT_STATE);
  }

  return Object.assign(cloneState(DEFAULT_STATE), state, {
    settings: normalizeSettings(state.settings || {}, DEFAULT_SETTINGS),
    items: Array.isArray(state.items) ? state.items : [],
    logs: Array.isArray(state.logs) ? state.logs : [],
  });
}

async function saveState(state) {
  state.updatedAt = new Date().toISOString();
  await storageSet({ [SCRAPER_STATE_KEY]: state });
}

function cloneState(state) {
  return JSON.parse(JSON.stringify(state));
}

async function addProfiles(text) {
  var parsed = parseProfileInput(text);
  var state = await getState();
  var knownUrls = new Set(state.items.map((item) => item.profileUrl));
  var added = [];
  var duplicates = [];
  var invalid = [];

  parsed.forEach((raw) => {
    var normalized = normalizeLinkedInInput(raw);
    if (!normalized.ok) {
      invalid.push({ input: raw, reason: normalized.error });
      return;
    }

    if (knownUrls.has(normalized.profileUrl)) {
      duplicates.push(normalized.profileUrl);
      return;
    }

    knownUrls.add(normalized.profileUrl);
    added.push({
      id: createId(),
      input: raw,
      type: normalized.type,
      slug: normalized.slug,
      profileUrl: normalized.profileUrl,
      scrapeUrl: normalized.scrapeUrl,
      status: "queued",
      posts: 0,
      attempts: 0,
      message: "Queued",
      filename: "",
      addedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  });

  state.items = state.items.concat(added);
  state.status = added.length
    ? `Added ${added.length} profile${added.length === 1 ? "" : "s"}.`
    : "No new profiles added.";

  appendLogToState(
    state,
    "info",
    `Add complete: ${added.length} added, ${duplicates.length} duplicate, ${invalid.length} invalid.`
  );
  await saveState(state);

  return { ok: true, added, duplicates, invalid, state };
}

async function saveSettings(nextSettings) {
  var state = await getState();
  state.settings = normalizeSettings(nextSettings, state.settings);
  state.status = "Settings saved.";
  appendLogToState(state, "info", getSettingsSummary(state.settings));
  await saveState(state);
  return { ok: true, state };
}

async function startScraper() {
  var state = await getState();
  var queuedCount = state.items.filter((item) => item.status === "queued").length;
  if (!queuedCount) {
    state.status = "Nothing queued.";
    appendLogToState(state, "warn", "Start requested, but there are no queued profiles.");
    await saveState(state);
    return { ok: false, error: "Nothing queued.", state };
  }

  state.running = true;
  state.status = "Starting scraper...";
  appendLogToState(state, "info", `Starting queue with ${queuedCount} queued profile${queuedCount === 1 ? "" : "s"}.`);
  await saveState(state);
  await applyPerformanceMode(state.settings.performanceMode);
  scheduleResumeAlarm();
  processQueue();
  return { ok: true, state };
}

async function pauseScraper() {
  var state = await getState();
  await cancelActiveScrape(state, "pause");
  state.running = false;
  state.items = state.items.map((item) => {
    if (item.id !== state.activeId || item.status !== "running") return item;
    return Object.assign({}, item, {
      status: "queued",
      message: "Paused",
      updatedAt: new Date().toISOString(),
    });
  });
  state.activeId = null;
  state.activeRunId = null;
  state.status = "Paused";
  appendLogToState(state, "info", state.status);
  await saveState(state);
  await applyPerformanceMode(false);
  return { ok: true, state };
}

async function clearCompleted() {
  var state = await getState();
  var before = state.items.length;
  state.items = state.items.filter((item) => item.status !== "done" && item.status !== "no_posts");
  state.status = `Cleared ${before - state.items.length} completed item${before - state.items.length === 1 ? "" : "s"}.`;
  appendLogToState(state, "info", state.status);
  await saveState(state);
  return { ok: true, state };
}

async function clearAll() {
  var state = await getState();
  await cancelActiveScrape(state, "clear");
  state.running = false;
  state.activeId = null;
  state.activeRunId = null;
  state.items = [];
  state.status = "Queue cleared.";
  appendLogToState(state, "warn", "Queue cleared by user.");
  await saveState(state);
  await applyPerformanceMode(false);
  return { ok: true, state };
}

async function clearLogs() {
  var state = await getState();
  state.logs = [];
  state.status = "Logs cleared.";
  await saveState(state);
  return { ok: true, state };
}

async function resetExtension() {
  var currentState = await getState();
  await cancelActiveScrape(currentState, "reset");
  await applyPerformanceMode(false);
  await storageClear();
  var state = cloneState(DEFAULT_STATE);
  state.status = "Extension reset. Fresh state restored.";
  appendLogToState(state, "info", state.status);
  await saveState(state);
  return { ok: true, state };
}

async function retryFailed() {
  var state = await getState();
  var count = 0;
  state.items = state.items.map((item) => {
    if (item.status === "error" || item.status === "skipped") {
      count++;
      return Object.assign({}, item, {
        status: "queued",
        message: "Queued for retry",
        posts: 0,
        attempts: 0,
        updatedAt: new Date().toISOString(),
      });
    }
    return item;
  });

  state.status = count ? `Queued ${count} failed item${count === 1 ? "" : "s"} for retry.` : "No failed items to retry.";
  appendLogToState(state, "info", state.status);
  await saveState(state);
  return { ok: true, state };
}

async function removeItem(itemId) {
  var state = await getState();
  var item = state.items.find((entry) => entry.id === itemId);
  if (!item) return { ok: false, error: "Queue item not found.", state };
  if (item.status === "running") return { ok: false, error: "Cannot remove the item currently running.", state };

  state.items = state.items.filter((entry) => entry.id !== itemId);
  state.status = `Removed ${item.slug || item.profileUrl}.`;
  appendLogToState(state, "warn", state.status);
  await saveState(state);
  return { ok: true, state };
}

async function requeueItem(itemId) {
  var state = await getState();
  var found = false;
  state.items = state.items.map((item) => {
    if (item.id !== itemId || item.status === "running") return item;
    found = true;
    return Object.assign({}, item, {
      status: "queued",
      posts: 0,
      attempts: 0,
      message: "Queued",
      updatedAt: new Date().toISOString(),
    });
  });

  if (!found) return { ok: false, error: "Queue item not found or currently running.", state };

  state.status = "Item queued again.";
  appendLogToState(state, "info", state.status);
  await saveState(state);
  return { ok: true, state };
}

async function processQueue() {
  if (isProcessingQueue) return;
  isProcessingQueue = true;

  try {
    while (true) {
      var state = await getState();
      if (!state.running) {
        await applyPerformanceMode(false);
        break;
      }

      var next = state.items.find((item) => item.status === "queued");
      if (!next) {
        state.running = false;
        state.activeId = null;
        state.status = "All queued profiles processed.";
        appendLogToState(state, "success", state.status);
        await saveState(state);
        await applyPerformanceMode(false);
        break;
      }

      await runQueueItem(next.id);
      var latestState = await getState();
      await sleep(latestState.settings.delaySeconds * 1000);
    }
  } finally {
    isProcessingQueue = false;
  }
}

async function runQueueItem(itemId) {
  var state = await getState();
  var settings = state.settings;
  var existingItem = state.items.find((entry) => entry.id === itemId);
  var nextAttempt = (existingItem && existingItem.attempts ? existingItem.attempts : 0) + 1;
  var runId = createId();

  state = await updateItem(itemId, {
    status: "running",
    attempts: nextAttempt,
    activeRunId: runId,
    message: "Opening LinkedIn activity page...",
    updatedAt: new Date().toISOString(),
  }, {
    running: true,
    activeId: itemId,
    activeRunId: runId,
    status: "Opening LinkedIn activity page...",
  });

  var item = state.items.find((entry) => entry.id === itemId);
  appendLogToState(state, "info", `Processing ${item.profileUrl} (${getSettingsSummary(settings)}, attempt ${nextAttempt}).`);
  await saveState(state);

  try {
    var scrapeUrl = getScrapeUrlForItem(item);
    var tabId = await ensureScraperTab(scrapeUrl);
    await updateRootState({
      scraperTabId: tabId,
      status: `Loading ${scrapeUrl}`,
    });

    await navigateAndWait(tabId, scrapeUrl, NAVIGATION_TIMEOUT_MS);
    await sleep(2500);

    await updateItem(itemId, {
      message: "Loading posts...",
      updatedAt: new Date().toISOString(),
    }, {
      status: "Loading posts...",
    });

    var response = await sendScrapeRequest(tabId, item, settings, runId);
    if (!response.ok) {
      throw new Error(response.error || "Content script failed to scrape the page.");
    }

    var currentState = await getState();
    if (!isRunStillCurrent(currentState, itemId, runId)) {
      return;
    }

    var rows = Array.isArray(response.data) ? response.data : [];
    var meta = response.meta || {};
    rows = rows.map((row) => Object.assign({}, row, {
      scrapeMode: settings.scrapeMode === "all" ? "until end" : `limit ${settings.postLimit}`,
      attempt: nextAttempt,
    }));
    var status = rows.length ? "done" : "no_posts";
    var reasonText = getStoppedReasonText(meta.stoppedReason);
    var message = rows.length
      ? `Saved ${rows.length} post${rows.length === 1 ? "" : "s"}${reasonText}.`
      : `No posts found${reasonText}.`;
    var csvRows = rows.length ? rows : [createStatusRow(item, "no post", message)];
    var filename = getCsvFilename(item, status);

    await downloadCSV(generateCSV(csvRows), filename);
    await updateItem(itemId, {
      status,
      posts: rows.length,
      message,
      filename,
      activeRunId: null,
      updatedAt: new Date().toISOString(),
    }, {
      activeId: null,
      activeRunId: null,
      status: message,
    });

    var doneState = await getState();
    appendLogToState(doneState, status === "done" ? "success" : "warn", `${message} ${item.profileUrl}`);
    await saveState(doneState);
  } catch (err) {
    var errorMessage = getErrorMessage(err);
    var currentState = await getState();
    if (!isRunStillCurrent(currentState, itemId, runId)) {
      return;
    }

    if (!isNonRetriableScrapeError(errorMessage) && nextAttempt <= settings.retryCount) {
      await updateItem(itemId, {
        status: "queued",
        activeRunId: null,
        message: `Retry ${nextAttempt}/${settings.retryCount}: ${errorMessage}`,
        updatedAt: new Date().toISOString(),
      }, {
        activeId: null,
        activeRunId: null,
        status: `Retrying after error: ${errorMessage}`,
      });

      var retryState = await getState();
      appendLogToState(retryState, "warn", `${item.profileUrl}: ${errorMessage}. Queued retry ${nextAttempt}/${settings.retryCount}.`);
      await saveState(retryState);
      return;
    }

    var filename = getCsvFilename(item, "error");
    await downloadCSV(generateCSV([createStatusRow(item, "error", errorMessage)]), filename).catch(() => {});
    await updateItem(itemId, {
      status: "error",
      posts: 0,
      message: errorMessage,
      filename,
      activeRunId: null,
      updatedAt: new Date().toISOString(),
    }, {
      activeId: null,
      activeRunId: null,
      status: `Error: ${errorMessage}`,
    });

    var errorState = await getState();
    appendLogToState(errorState, "error", `${item.profileUrl}: ${errorMessage}`);
    await saveState(errorState);
  }
}

function isRunStillCurrent(state, itemId, runId) {
  var item = state.items.find((entry) => entry.id === itemId);
  return Boolean(
    state.running &&
    state.activeId === itemId &&
    state.activeRunId === runId &&
    item &&
    item.status === "running" &&
    item.activeRunId === runId
  );
}

async function cancelActiveScrape(state, reason) {
  if (!state || !state.scraperTabId || !state.activeRunId) return;

  try {
    await tabsSendMessage(state.scraperTabId, {
      action: "cancelLinkedInScrape",
      runId: state.activeRunId,
      reason,
    });
  } catch (err) {
    // The tab may have navigated or the content script may be gone. State guards still prevent stale writes.
  }
}

function isNonRetriableScrapeError(message) {
  return /scraping timed out|navigated away from the posts feed/i.test(message || "");
}

async function updateItem(itemId, itemPatch, rootPatch) {
  var state = await getState();
  state.items = state.items.map((item) => {
    if (item.id !== itemId) return item;
    return Object.assign({}, item, itemPatch);
  });
  Object.assign(state, rootPatch || {});
  await saveState(state);
  return state;
}

async function updateRootState(rootPatch) {
  var state = await getState();
  Object.assign(state, rootPatch || {});
  await saveState(state);
  return state;
}

async function recordHeartbeat(message) {
  var state = await getState();
  if (!state.activeId) return;
  if (message.runId && state.activeRunId && message.runId !== state.activeRunId) return;

  var target = message.maxPosts ? message.maxPosts : "end";
  state.status = `Loading posts (${message.loadedPosts || 0}/${target})...`;
  state.items = state.items.map((item) => {
    if (item.id !== state.activeId) return item;
    return Object.assign({}, item, {
      message: state.status,
      updatedAt: new Date().toISOString(),
    });
  });
  await saveState(state);
}

async function resumeIfNeeded() {
  var state = await getState();
  if (state.running && state.items.some((item) => item.status === "queued")) {
    await applyPerformanceMode(state.settings.performanceMode);
    processQueue();
  } else {
    await applyPerformanceMode(false);
  }
}

function scheduleResumeAlarm() {
  chrome.alarms.create("linkedin-scraper-resume", { periodInMinutes: 1 });
}

async function ensureScraperTab() {
  var state = await getState();
  if (state.scraperTabId) {
    try {
      var existing = await tabsGet(state.scraperTabId);
      if (existing && existing.id) return existing.id;
    } catch (err) {
      await updateRootState({ scraperTabId: null });
    }
  }

  var tab = await tabsCreate({ url: "https://www.linkedin.com/", active: true });
  await updateRootState({ scraperTabId: tab.id });
  return tab.id;
}

function navigateAndWait(tabId, url, timeoutMs) {
  return new Promise((resolve, reject) => {
    var settled = false;
    var timeout = setTimeout(() => {
      cleanup();
      reject(new Error("LinkedIn page load timed out."));
    }, timeoutMs);

    function cleanup() {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      chrome.tabs.onUpdated.removeListener(listener);
    }

    function listener(updatedTabId, changeInfo) {
      if (updatedTabId === tabId && changeInfo.status === "complete") {
        cleanup();
        resolve();
      }
    }

    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.update(tabId, { url }, () => {
      if (chrome.runtime.lastError) {
        cleanup();
        reject(new Error(chrome.runtime.lastError.message));
      }
    });
  });
}

async function sendScrapeRequest(tabId, item, settings, runId) {
  var payload = {
    action: "scrapeLinkedInPosts",
    runId,
    pageUrl: item.profileUrl,
    profileType: item.type,
    scrapeMode: settings.scrapeMode,
    maxPosts: settings.scrapeMode === "all" ? null : settings.postLimit,
    maxRuntimeMs: settings.scrapeMode === "all" ? FULL_SCRAPE_RUNTIME_MS : LIMITED_SCRAPE_RUNTIME_MS,
    performanceMode: Boolean(settings.performanceMode),
  };
  var timeoutMs = settings.scrapeMode === "all" ? FULL_SCRAPE_TIMEOUT_MS : SCRAPE_TIMEOUT_MS;

  try {
    return await withTimeout(tabsSendMessage(tabId, payload), timeoutMs, "Scraping timed out.");
  } catch (err) {
    if (!shouldRetryAfterInjectingContentScript(err)) {
      throw err;
    }

    await chromeScriptingExecuteScript({ target: { tabId }, files: ["contentScript.js"] });
    await sleep(1000);
    return withTimeout(tabsSendMessage(tabId, payload), timeoutMs, "Scraping timed out.");
  }
}

function shouldRetryAfterInjectingContentScript(err) {
  var message = getErrorMessage(err).toLowerCase();
  return message.includes("receiving end does not exist") ||
    message.includes("could not establish connection") ||
    message.includes("no response from content script");
}

function getStoppedReasonText(reason) {
  switch (reason) {
    case "target_reached":
      return "";
    case "explicit_end":
      return " (end of feed detected)";
    case "stable_end":
      return " (stable end of feed detected)";
    case "no_progress_limit":
      return " (stopped after repeated no-progress checks)";
    case "time_budget":
      return " (time budget reached)";
    case "cancelled":
      return " (cancelled)";
    case "stalled":
      return " (stalled for 10 seconds)";
    case "max_scrolls":
      return " (scroll safety limit reached)";
    default:
      return "";
  }
}

function normalizeSettings(nextSettings, baseSettings) {
  var base = Object.assign({}, DEFAULT_SETTINGS, baseSettings || {});
  var scrapeMode = nextSettings.scrapeMode === "all" ? "all" : "limit";
  var postLimit = clampInteger(nextSettings.postLimit, base.postLimit, 1, 5000);
  var delaySeconds = clampInteger(nextSettings.delaySeconds, base.delaySeconds, 0, 120);
  var retryCount = clampInteger(nextSettings.retryCount, base.retryCount, 0, 5);
  var performanceMode = typeof nextSettings.performanceMode === "boolean"
    ? nextSettings.performanceMode
    : Boolean(base.performanceMode);

  return {
    scrapeMode,
    postLimit,
    delaySeconds,
    retryCount,
    performanceMode,
  };
}

function clampInteger(value, fallback, min, max) {
  var parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed)) parsed = fallback;
  if (!Number.isFinite(parsed)) parsed = min;
  return Math.max(min, Math.min(max, parsed));
}

function getSettingsSummary(settings) {
  var depth = settings.scrapeMode === "all" ? "until end" : `${settings.postLimit} post limit`;
  var performance = settings.performanceMode ? "performance mode on" : "performance mode off";
  return `Scrape ${depth}, ${settings.delaySeconds}s delay, ${settings.retryCount} retr${settings.retryCount === 1 ? "y" : "ies"}, ${performance}`;
}

async function applyPerformanceMode(enabled) {
  if (!chrome.declarativeNetRequest || !chrome.declarativeNetRequest.updateDynamicRules) {
    return;
  }

  var addRules = enabled ? [
    buildPerformanceRule(9101, "image"),
    buildPerformanceRule(9102, "media"),
    buildPerformanceRule(9103, "font"),
  ] : [];

  await updateDynamicRules({
    removeRuleIds: PERFORMANCE_RULE_IDS,
    addRules,
  });
}

function buildPerformanceRule(id, resourceType) {
  return {
    id,
    priority: 1,
    action: { type: "block" },
    condition: {
      urlFilter: "|https://",
      initiatorDomains: ["linkedin.com", "www.linkedin.com"],
      resourceTypes: [resourceType],
    },
  };
}

function parseProfileInput(text) {
  var cleaned = String(text || "").trim();
  if (!cleaned) return [];

  try {
    var parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed)) {
      return parsed.map(String).map(cleanInputLine).filter(Boolean);
    }
  } catch (err) {
    // Plain multiline input is the normal path.
  }

  return cleaned
    .split(/\r?\n/)
    .flatMap((line) => line.split(/,(?=\s*(?:"|'|https?:\/\/|www\.|linkedin\.|\/|[a-zA-Z0-9_-]+))/))
    .map(cleanInputLine)
    .filter(Boolean);
}

function cleanInputLine(line) {
  return String(line || "")
    .trim()
    .replace(/^[\s"'`]+|[\s"',;`]+$/g, "")
    .trim();
}

function normalizeLinkedInInput(rawInput) {
  var raw = cleanInputLine(rawInput);
  if (!raw) return { ok: false, error: "Empty line." };

  var candidate = raw;
  if (candidate.startsWith("linkedin.com/") || candidate.startsWith("www.linkedin.com/")) {
    candidate = "https://" + candidate;
  } else if (candidate.startsWith("/")) {
    candidate = "https://www.linkedin.com" + candidate;
  } else if (!/^[a-z]+:\/\//i.test(candidate)) {
    if (/^(in|company|school|showcase)\//i.test(candidate)) {
      candidate = "https://www.linkedin.com/" + candidate;
    } else {
      candidate = "https://www.linkedin.com/in/" + candidate;
    }
  }

  var url;
  try {
    url = new URL(candidate);
  } catch (err) {
    return { ok: false, error: "Not a valid URL or LinkedIn slug." };
  }

  var host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (!host.endsWith("linkedin.com")) {
    return { ok: false, error: "Only LinkedIn profile or company URLs are supported." };
  }

  var segments = url.pathname
    .replace(/\/+/g, "/")
    .split("/")
    .map((segment) => segment.trim())
    .filter(Boolean);

  if (!segments.length) {
    return { ok: false, error: "Missing LinkedIn profile path." };
  }

  var root = segments[0].toLowerCase();
  var slug = segments[1] ? decodeURIComponent(segments[1]).trim() : "";
  if (!slug) {
    return { ok: false, error: "Missing LinkedIn profile slug." };
  }

  if (root === "in") {
    return buildNormalizedUrl("person", "in", slug);
  }

  if (root === "company" || root === "school" || root === "showcase") {
    return buildNormalizedUrl("company", root, slug);
  }

  return { ok: false, error: `Unsupported LinkedIn URL type: /${root}/.` };
}

function buildNormalizedUrl(type, root, slug) {
  var safeSlug = encodeURIComponent(slug).replace(/%2D/g, "-");
  var basePath = `/${root}/${safeSlug}/`;
  var profileUrl = `https://www.linkedin.com${basePath}`;
  var scrapeUrl = type === "person"
    ? `https://www.linkedin.com${basePath}recent-activity/all/`
    : `https://www.linkedin.com${basePath}posts/?feedView=all`;

  return {
    ok: true,
    type,
    slug,
    profileUrl,
    scrapeUrl,
  };
}

function getScrapeUrlForItem(item) {
  var normalized = normalizeLinkedInInput(item.profileUrl || item.input || "");
  if (normalized.ok) return normalized.scrapeUrl;

  if (item.scrapeUrl && item.type === "company" && !item.scrapeUrl.includes("feedView=all")) {
    var separator = item.scrapeUrl.includes("?") ? "&" : "?";
    return `${item.scrapeUrl}${separator}feedView=all`;
  }

  return item.scrapeUrl || item.profileUrl;
}

function generateCSV(dataArray) {
  var headers = [
    "ProfileURL",
    "ProfileType",
    "PageName",
    "Content",
    "PostDate",
    "RawTime",
    "Likes",
    "Comments",
    "PostURL",
    "ScrapeMode",
    "Attempt",
    "Status",
    "Message",
  ];

  var rows = [headers.join(",")];
  dataArray.forEach((item) => {
    rows.push([
      quoteCSV(item.pageUrl || item.profileUrl || ""),
      quoteCSV(item.profileType || ""),
      quoteCSV(item.pageName || ""),
      quoteCSV(item.content || ""),
      quoteCSV(item.postDate || ""),
      quoteCSV(item.rawTime || ""),
      quoteCSV(item.likes || ""),
      quoteCSV(item.comments || ""),
      quoteCSV(item.postUrl || ""),
      quoteCSV(item.scrapeMode || ""),
      quoteCSV(item.attempt || ""),
      quoteCSV(item.status || "ok"),
      quoteCSV(item.message || ""),
    ].join(","));
  });

  return rows.join("\n");
}

function createStatusRow(item, status, message) {
  return {
    pageUrl: item.profileUrl,
    profileType: item.type,
    pageName: item.slug || "",
    content: "",
    postDate: "",
    rawTime: "",
    likes: "",
    comments: "",
    postUrl: "",
    scrapeMode: "",
    attempt: item.attempts || "",
    status,
    message,
  };
}

async function downloadCSV(csvString, filename) {
  var dataUrl = "data:text/csv;charset=utf-8,%EF%BB%BF" + encodeURIComponent(csvString);
  await downloadsDownload({
    url: dataUrl,
    filename: filename,
    conflictAction: "uniquify",
    saveAs: false,
  });
}

function getCsvFilename(item, status) {
  var typePrefix = item.type === "person" ? "person" : "company";
  var slug = sanitizeFilename(item.slug || "linkedin-profile");
  var suffix = status === "done" ? "" : `-${status}`;
  return `linkedin-scraper/${typePrefix}-${slug}${suffix}.csv`;
}

function sanitizeFilename(value) {
  return String(value || "linkedin-profile")
    .replace(/[^a-z0-9_-]+/gi, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "linkedin-profile";
}

function quoteCSV(str) {
  var safe = String(str || "");
  return `"${safe.replace(/"/g, '""')}"`;
}

function appendLogToState(state, level, message) {
  state.logs = Array.isArray(state.logs) ? state.logs : [];
  state.logs.unshift({
    id: createId(),
    level,
    message,
    time: new Date().toISOString(),
  });
  state.logs = state.logs.slice(0, MAX_LOGS);
}

function createId() {
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function getErrorMessage(err) {
  if (!err) return "Unknown error.";
  return err.message || String(err);
}

function withTimeout(promise, timeoutMs, message) {
  return new Promise((resolve, reject) => {
    var timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
    promise
      .then((value) => {
        clearTimeout(timeout);
        resolve(value);
      })
      .catch((err) => {
        clearTimeout(timeout);
        reject(err);
      });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function storageGet(key) {
  return new Promise((resolve) => chrome.storage.local.get(key, resolve));
}

function storageSet(value) {
  return new Promise((resolve) => chrome.storage.local.set(value, resolve));
}

function storageClear() {
  return new Promise((resolve) => chrome.storage.local.clear(resolve));
}

function tabsGet(tabId) {
  return new Promise((resolve, reject) => {
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      resolve(tab);
    });
  });
}

function tabsCreate(createProperties) {
  return new Promise((resolve, reject) => {
    chrome.tabs.create(createProperties, (tab) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      resolve(tab);
    });
  });
}

function tabsSendMessage(tabId, message) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, message, (response) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      resolve(response || { ok: false, error: "No response from content script." });
    });
  });
}

function chromeScriptingExecuteScript(details) {
  return new Promise((resolve, reject) => {
    chrome.scripting.executeScript(details, (result) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      resolve(result);
    });
  });
}

function downloadsDownload(options) {
  return new Promise((resolve, reject) => {
    chrome.downloads.download(options, (downloadId) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      resolve(downloadId);
    });
  });
}

function updateDynamicRules(options) {
  return new Promise((resolve, reject) => {
    chrome.declarativeNetRequest.updateDynamicRules(options, () => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      resolve();
    });
  });
}
