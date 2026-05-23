// contentScript.js

var LINKEDIN_SCRAPER_MAX_POSTS = 30;
var LINKEDIN_SCRAPER_MAX_SCROLLS = 800;
var LINKEDIN_SCRAPER_LIMIT_NO_PROGRESS = 18;
var LINKEDIN_SCRAPER_BOTTOM_STABLE_LIMIT = 5;
var LINKEDIN_SCRAPER_LIMIT_RUNTIME_MS = 165000;
var LINKEDIN_SCRAPER_FULL_RUNTIME_MS = 540000;
var LINKEDIN_SCRAPER_STALL_MS = 10000;

if (!globalThis.__linkedinScraperContentLoaded) {
  globalThis.__linkedinScraperContentLoaded = true;
  globalThis.__linkedinScraperCancelledRuns = globalThis.__linkedinScraperCancelledRuns || new Set();

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === "cancelLinkedInScrape") {
      if (request.runId) {
        globalThis.__linkedinScraperCancelledRuns.add(request.runId);
      }
      sendResponse({ ok: true });
      return false;
    }

    if (request.action !== "scrapeLinkedInPosts") return false;

    scrapeLinkedInPosts({
      runId: request.runId || "",
      pageUrl: request.pageUrl || window.location.href,
      profileType: request.profileType || "",
      scrapeMode: request.scrapeMode === "all" ? "all" : "limit",
      maxPosts: request.scrapeMode === "all" ? null : (request.maxPosts || LINKEDIN_SCRAPER_MAX_POSTS),
      maxRuntimeMs: request.maxRuntimeMs || (request.scrapeMode === "all" ? LINKEDIN_SCRAPER_FULL_RUNTIME_MS : LINKEDIN_SCRAPER_LIMIT_RUNTIME_MS),
      performanceMode: Boolean(request.performanceMode),
    })
      .then((result) => sendResponse({ ok: true, data: result.data, meta: result.meta }))
      .catch((err) => sendResponse({ ok: false, error: getErrorMessage(err), data: [] }));

    return true;
  });
}

async function scrapeLinkedInPosts(options) {
  clearScrapeCancellation(options);
  await waitForDocumentReady();
  await waitForLinkedInShell();

  if (isLoginOrChallengePage()) {
    throw new Error("LinkedIn is asking for sign-in or verification.");
  }

  if (options.performanceMode) {
    applyLightweightPageTweaks();
  }

  window.scrollTo(0, 0);
  await sleep(1000);

  var collector = createPostCollector(options);
  collector.startedAt = Date.now();
  collector.deadlineAt = collector.startedAt + options.maxRuntimeMs;
  resetStallTracker(collector);
  collectVisiblePosts(collector);
  var stoppedReason = await scrollUntilDoneWithHeartbeat(options, collector);

  var posts = getCollectedPosts(collector, options.maxPosts);
  return {
    data: posts,
    meta: {
      loadedPosts: getPostElements().length,
      returnedPosts: posts.length,
      url: window.location.href,
      stoppedReason,
      elapsedMs: Date.now() - collector.startedAt,
    },
  };
}

async function scrollUntilDoneWithHeartbeat(options, collector) {
  var maxPosts = options.maxPosts;
  var attemptsSinceLastGrowth = 0;
  var stableBottomCycles = 0;
  var lastCollectedCount = collector.results.length;
  var lastHeight = 0;
  var maxAttempts = options.scrapeMode === "all" ? 8 : LINKEDIN_SCRAPER_LIMIT_NO_PROGRESS;
  var scrolls = 0;

  var stoppedReason = "unknown";

  while (attemptsSinceLastGrowth < maxAttempts && scrolls < LINKEDIN_SCRAPER_MAX_SCROLLS) {
    ensureStillOnScrapeSurface();
    collectVisiblePosts(collector);
    if (isScrapeCancelled(options)) {
      stoppedReason = "cancelled";
      break;
    }
    if (maxPosts && collector.results.length >= maxPosts) {
      stoppedReason = "target_reached";
      break;
    }
    if (isTimeBudgetExceeded(collector)) {
      stoppedReason = "time_budget";
      break;
    }
    if (isViewportStalled(collector)) {
      stoppedReason = "stalled";
      break;
    }

    sendHeartbeat(collector.results.length, maxPosts, options.runId);
    expandVisiblePostText();
    if (options.performanceMode) {
      applyLightweightPageTweaks();
    }

    await scrollLikeHumanAndCollect(options, collector);
    if (isScrapeCancelled(options)) {
      stoppedReason = "cancelled";
      break;
    }
    if (maxPosts && collector.results.length >= maxPosts) {
      stoppedReason = "target_reached";
      break;
    }
    if (isTimeBudgetExceeded(collector)) {
      stoppedReason = "time_budget";
      break;
    }
    if (isViewportStalled(collector)) {
      stoppedReason = "stalled";
      break;
    }

    scrollToFeedBoundary();
    await waitAndCollect(options, collector);
    if (isScrapeCancelled(options)) {
      stoppedReason = "cancelled";
      break;
    }
    scrolls++;

    var newCollectedCount = collector.results.length;
    var newHeight = document.body.scrollHeight;
    var grew = newCollectedCount > lastCollectedCount || newHeight > lastHeight + 40;

    if (!grew) {
      attemptsSinceLastGrowth++;
    } else {
      attemptsSinceLastGrowth = 0;
      stableBottomCycles = 0;
      lastCollectedCount = newCollectedCount;
      lastHeight = newHeight;
    }

    if (maxPosts && collector.results.length < maxPosts && isProbablyAtFeedEnd()) {
      stableBottomCycles++;
      if (hasExplicitFeedEndText() || stableBottomCycles >= LINKEDIN_SCRAPER_BOTTOM_STABLE_LIMIT) {
        stoppedReason = hasExplicitFeedEndText() ? "explicit_end" : "stable_end";
        break;
      }
    } else if (grew || !isNearPageBottom()) {
      stableBottomCycles = 0;
    }
  }

  if (stoppedReason === "unknown") {
    if (scrolls >= LINKEDIN_SCRAPER_MAX_SCROLLS) {
      stoppedReason = "max_scrolls";
    } else if (attemptsSinceLastGrowth >= maxAttempts) {
      stoppedReason = "no_progress_limit";
    }
  }

  collectVisiblePosts(collector);
  var finalCount = collector.results.length;
  sendHeartbeat(maxPosts ? Math.min(finalCount, maxPosts) : finalCount, maxPosts, options.runId);
  return stoppedReason;
}

function clearScrapeCancellation(options) {
  if (options.runId) {
    globalThis.__linkedinScraperCancelledRuns.delete(options.runId);
  }
}

function isScrapeCancelled(options) {
  return Boolean(options.runId && globalThis.__linkedinScraperCancelledRuns.has(options.runId));
}

function isProbablyAtFeedEnd() {
  return isNearPageBottom() && !isLinkedInLoadingMore();
}

function isNearPageBottom() {
  var scrollBottom = window.scrollY + window.innerHeight;
  var pageHeight = Math.max(
    document.body.scrollHeight,
    document.documentElement ? document.documentElement.scrollHeight : 0
  );

  return pageHeight - scrollBottom < Math.max(220, window.innerHeight * 0.25);
}

function isLinkedInLoadingMore() {
  var loaderSelectors = [
    ".artdeco-loader",
    ".artdeco-spinner",
    "[data-test-artdeco-loader]",
    ".feed-shared-update-v2__loading",
    ".scaffold-finite-scroll__load-button",
  ];

  return loaderSelectors.some((selector) => {
    return Array.from(document.querySelectorAll(selector)).some(isVisible);
  });
}

function hasExplicitFeedEndText() {
  var text = cleanText(document.body ? document.body.innerText : "").toLowerCase();
  return [
    "no more posts",
    "no more results",
    "nothing else to show",
    "you've reached the end",
    "you have reached the end",
    "hasn't posted lately",
    "has not posted lately",
    "no posts yet",
    "no activity",
  ].some((phrase) => text.includes(phrase));
}

function ensureStillOnScrapeSurface() {
  var path = window.location.pathname;
  if (/\/video\/live\/|\/feed\/update\//i.test(path)) {
    throw new Error(`LinkedIn navigated away from the posts feed: ${window.location.href}`);
  }
}

async function waitAndCollect(options, collector) {
  var totalWait = options.scrapeMode === "all" ? 3600 : 2800;
  var step = 400;
  var waited = 0;

  while (waited < totalWait) {
    if (isScrapeCancelled(options)) break;
    if (isTimeBudgetExceeded(collector)) break;

    await sleep(step);
    waited += step;
    collectVisiblePosts(collector);
    if (isViewportStalled(collector)) break;

    if (options.performanceMode) {
      applyLightweightPageTweaks();
    }
  }
}

async function scrollLikeHumanAndCollect(options, collector) {
  var steps = options.scrapeMode === "all" ? 7 : 9;
  var delay = options.scrapeMode === "all" ? 450 : 380;
  var distance = Math.max(Math.round(window.innerHeight * 0.65), 520);

  for (var i = 0; i < steps; i++) {
    if (isScrapeCancelled(options)) break;
    if (isTimeBudgetExceeded(collector)) break;

    window.scrollBy(0, distance);
    await sleep(delay);
    collectVisiblePosts(collector);
    if (isViewportStalled(collector)) break;

    if (options.performanceMode) {
      applyLightweightPageTweaks();
    }

    if (options.maxPosts && collector.results.length >= options.maxPosts) {
      break;
    }
  }
}

function isTimeBudgetExceeded(collector) {
  return collector.deadlineAt && Date.now() >= collector.deadlineAt;
}

function resetStallTracker(collector) {
  collector.stallSnapshot = getStallSnapshot(collector);
  collector.stallStartedAt = Date.now();
}

function updateStallTracker(collector) {
  var nextSnapshot = getStallSnapshot(collector);
  if (isSameStallSnapshot(collector.stallSnapshot, nextSnapshot)) {
    return;
  }

  collector.stallSnapshot = nextSnapshot;
  collector.stallStartedAt = Date.now();
}

function isViewportStalled(collector) {
  updateStallTracker(collector);
  return Date.now() - collector.stallStartedAt >= LINKEDIN_SCRAPER_STALL_MS;
}

function getStallSnapshot(collector) {
  return {
    count: collector.results.length,
    height: Math.round(Math.max(
      document.body.scrollHeight,
      document.documentElement ? document.documentElement.scrollHeight : 0
    )),
    y: Math.round(window.scrollY),
  };
}

function isSameStallSnapshot(a, b) {
  if (!a || !b) return false;
  return a.count === b.count &&
    Math.abs(a.height - b.height) < 8 &&
    Math.abs(a.y - b.y) < 8;
}

function scrollToFeedBoundary() {
  var postElements = getPostElements();
  var lastPost = postElements[postElements.length - 1];

  if (lastPost && lastPost.scrollIntoView) {
    lastPost.scrollIntoView({ block: "end", inline: "nearest" });
  }

  window.scrollTo(0, document.body.scrollHeight);
}

function applyLightweightPageTweaks() {
  document.documentElement.classList.add("linkedin-scraper-lite");

  if (!document.getElementById("linkedin-scraper-lite-style")) {
    var style = document.createElement("style");
    style.id = "linkedin-scraper-lite-style";
    style.textContent = [
      ".linkedin-scraper-lite img,",
      ".linkedin-scraper-lite video,",
      ".linkedin-scraper-lite picture,",
      ".linkedin-scraper-lite iframe,",
      ".linkedin-scraper-lite canvas {",
      "  display: none !important;",
      "}",
      ".linkedin-scraper-lite * {",
      "  animation: none !important;",
      "  transition: none !important;",
      "}",
    ].join("\n");
    document.documentElement.appendChild(style);
  }

  document.querySelectorAll("video").forEach((video) => {
    try {
      video.pause();
      video.preload = "none";
    } catch (err) {
      // Best effort only.
    }
  });

  document.querySelectorAll("img").forEach((img) => {
    img.loading = "lazy";
  });
}

function scrapePosts(pageUrl, profileType, maxPosts) {
  var collector = createPostCollector({ pageUrl, profileType });
  collectVisiblePosts(collector);
  return getCollectedPosts(collector, maxPosts);
}

function createPostCollector(options) {
  return {
    pageUrl: options.pageUrl,
    profileType: options.profileType,
    pageName: getPageName(),
    seen: new Set(),
    results: [],
  };
}

function collectVisiblePosts(collector) {
  getPostElements().forEach((postEl) => {
    var record = parsePostElement(postEl, collector);
    if (!record || collector.seen.has(record.key)) return;

    collector.seen.add(record.key);
    collector.results.push(record.post);
  });
}

function getCollectedPosts(collector, maxPosts) {
  return (maxPosts ? collector.results.slice(0, maxPosts) : collector.results).map((post) => Object.assign({}, post));
}

function parsePostElement(postEl, collector) {
  try {
    var postUrl = getPostUrl(postEl);
    var rawTime = getFirstText(postEl, [
      ".update-components-actor__sub-description span",
      ".update-components-actor__sub-description",
      ".feed-shared-actor__sub-description span",
      "a[href*='/feed/update/'] span[aria-hidden='true']",
      "span[aria-hidden='true']",
    ]) || "Unknown";
    var content = getPostContent(postEl);
    var key = getPostKey(postEl, postUrl, rawTime, content);

    return {
      key,
      post: {
        pageUrl: collector.pageUrl,
        profileType: collector.profileType,
        pageName: collector.pageName,
        content,
        postDate: convertRelativeTime(rawTime),
        rawTime: cleanText(rawTime),
        likes: getReactionCount(postEl),
        comments: getCommentCount(postEl),
        postUrl,
        status: "ok",
        message: "",
      },
    };
  } catch (err) {
    console.warn("Error parsing LinkedIn post:", err);
    return null;
  }
}

function getPostKey(postEl, postUrl, rawTime, content) {
  if (postUrl) return postUrl;

  var urn = getActivityUrn(postEl);
  if (urn) return urn;

  return `${cleanText(rawTime)}::${cleanText(content).slice(0, 500)}::${collectorSafeIndex(postEl)}`;
}

function getActivityUrn(postEl) {
  var attributes = ["data-urn", "data-id", "data-activity-urn"];
  for (var i = 0; i < attributes.length; i++) {
    var directValue = postEl.getAttribute(attributes[i]);
    if (directValue && /activity|urn:li:/i.test(directValue)) return directValue;
  }

  var urnEl = postEl.querySelector("[data-urn*='activity'], [data-id*='activity'], [data-activity-urn]");
  if (!urnEl) return "";

  for (var j = 0; j < attributes.length; j++) {
    var nestedValue = urnEl.getAttribute(attributes[j]);
    if (nestedValue && /activity|urn:li:/i.test(nestedValue)) return nestedValue;
  }

  return "";
}

function collectorSafeIndex(postEl) {
  var postElements = getPostElements();
  var index = postElements.indexOf(postEl);
  return index >= 0 ? index : "";
}

function getPostElements() {
  var selectors = [
    "div.feed-shared-update-v2",
    "div.occludable-update",
    "li.profile-creator-shared-feed-update__container",
    "div[data-urn*='activity']",
  ];
  var elements = [];
  var seen = new Set();

  selectors.forEach((selector) => {
    document.querySelectorAll(selector).forEach((el) => {
      var postEl = el.closest("div.feed-shared-update-v2, div.occludable-update, li.profile-creator-shared-feed-update__container, div[data-urn*='activity']") || el;
      if (seen.has(postEl)) return;
      if (!isVisible(postEl)) return;
      if (!looksLikePost(postEl)) return;
      seen.add(postEl);
      elements.push(postEl);
    });
  });

  return elements;
}

function looksLikePost(el) {
  var text = getText(el);
  if (text.length < 12) return false;
  if (el.querySelector(".update-components-text, .feed-shared-update-v2__description, a[href*='/feed/update/']")) return true;
  return /like|comment|repost|reaction|followers?|connections?/i.test(text);
}

function getPostContent(postEl) {
  expandVisiblePostText(postEl);
  var content = getFirstText(postEl, [
    ".update-components-text",
    ".feed-shared-update-v2__description",
    ".feed-shared-inline-show-more-text",
    ".break-words",
  ]);

  if (!content) {
    content = getText(postEl)
      .split(/\n+/)
      .filter((line) => !/^(like|comment|repost|send|share)$/i.test(line.trim()))
      .slice(0, 12)
      .join(" ");
  }

  return cleanText(content || "No content found");
}

function getReactionCount(postEl) {
  var text = getFirstText(postEl, [
    ".social-details-social-counts__reactions-count",
    "button[aria-label*='reaction']",
    "span.social-details-social-counts__social-proof-text",
  ]);
  return cleanCount(text);
}

function getCommentCount(postEl) {
  var text = getFirstText(postEl, [
    ".social-details-social-counts__comments",
    "button[aria-label*='comment']",
    "li.social-details-social-counts__comments",
  ]);
  return cleanCount(text);
}

function getPostUrl(postEl) {
  var link = postEl.querySelector([
    "a[href*='/feed/update/']",
    "a[href*='activity-']",
    "a[href*='urn:li:activity']",
    "a[href*='/posts/']",
  ].join(", "));
  if (!link || !link.href) return "";

  try {
    var url = new URL(link.href);
    if (url.pathname.includes("/posts/") && !url.pathname.includes("activity")) {
      return "";
    }
    url.search = "";
    url.hash = "";
    return url.href;
  } catch (err) {
    return link.href;
  }
}

function getPageName() {
  var name = getFirstText(document, [
    "h1.text-heading-xlarge",
    ".pv-text-details__left-panel h1",
    ".org-top-card-summary__title",
    ".org-top-card-primary-content__title",
    "main h1",
  ]);

  if (name) return cleanText(name);

  return cleanText(document.title.replace("| LinkedIn", "").replace("Posts", "").trim());
}

function getFirstText(root, selectors) {
  for (var i = 0; i < selectors.length; i++) {
    var el = root.querySelector(selectors[i]);
    if (el && getText(el)) {
      return getText(el);
    }
  }
  return "";
}

function getText(el) {
  return (el && el.innerText ? el.innerText : "").trim();
}

function expandVisiblePostText(root) {
  var scope = root || document;
  scope.querySelectorAll("button").forEach((button) => {
    if (!isSafeExpandButton(button)) return;

    try {
      button.click();
    } catch (err) {
      // Non-critical. The fallback text extraction still works.
    }
  });
}

function isSafeExpandButton(button) {
  if (!button || button.closest("a[href]")) return false;

  var text = getText(button).toLowerCase();
  var ariaLabel = (button.getAttribute("aria-label") || "").toLowerCase();
  var title = (button.getAttribute("title") || "").toLowerCase();
  var combined = `${text} ${ariaLabel} ${title}`.trim();

  if (!combined) return false;
  if (/comment|reaction|like|share|repost|send|follow|message|video|live|play|open/i.test(combined)) return false;

  return /\bsee more\b|\bshow more\b|more text|expand/i.test(combined);
}

function sendHeartbeat(loadedPosts, maxPosts, runId) {
  chrome.runtime.sendMessage({
    action: "scrapeHeartbeat",
    runId,
    loadedPosts,
    maxPosts: maxPosts || null,
  }).catch(() => {});
}

function isVisible(el) {
  var rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function isLoginOrChallengePage() {
  var url = window.location.href;
  var title = document.title || "";
  return /\/login|checkpoint|challenge/i.test(url) || /sign in|security verification/i.test(title);
}

async function waitForDocumentReady() {
  if (document.readyState === "complete" || document.readyState === "interactive") return;
  await new Promise((resolve) => {
    document.addEventListener("DOMContentLoaded", resolve, { once: true });
  });
}

async function waitForLinkedInShell() {
  var maxWaitMs = 15000;
  var started = Date.now();
  while (Date.now() - started < maxWaitMs) {
    if (document.querySelector("main") || getPostElements().length) return;
    await sleep(500);
  }
}

function cleanCount(value) {
  var text = cleanText(value || "0").toLowerCase();
  var match = text.match(/([\d,.]+)\s*([kmb])?/i);
  if (!match) return "0";

  var number = parseFloat(match[1].replace(/,/g, ""));
  if (!Number.isFinite(number)) return "0";

  var suffix = (match[2] || "").toLowerCase();
  if (suffix === "k") number *= 1000;
  if (suffix === "m") number *= 1000000;
  if (suffix === "b") number *= 1000000000;

  return String(Math.round(number));
}

function convertRelativeTime(timeString) {
  var cleaned = cleanText(timeString).toLowerCase();
  if (!cleaned || cleaned === "unknown") return "Unknown";

  var now = new Date();
  if (/now|just now/.test(cleaned)) return formatDate(now);

  var match = cleaned.match(/(\d+)\s*(mo|month|months|min|mins|m|w|week|weeks|d|day|days|y|yr|year|years|h|hr|hour|hours)/i);
  if (!match) return "Unknown";

  var value = parseInt(match[1], 10);
  var unit = match[2].toLowerCase();

  if (unit === "mo" || unit.startsWith("month")) now.setMonth(now.getMonth() - value);
  else if (unit === "m" || unit.startsWith("min")) now.setMinutes(now.getMinutes() - value);
  else if (unit === "w" || unit.startsWith("week")) now.setDate(now.getDate() - value * 7);
  else if (unit === "d" || unit.startsWith("day")) now.setDate(now.getDate() - value);
  else if (unit === "y" || unit === "yr" || unit.startsWith("year")) now.setFullYear(now.getFullYear() - value);
  else if (unit === "h" || unit === "hr" || unit.startsWith("hour")) now.setHours(now.getHours() - value);
  else return "Unknown";

  return formatDate(now);
}

function formatDate(dateObj) {
  var yyyy = dateObj.getFullYear();
  var mm = String(dateObj.getMonth() + 1).padStart(2, "0");
  var dd = String(dateObj.getDate()).padStart(2, "0");
  var hh = String(dateObj.getHours()).padStart(2, "0");
  var min = String(dateObj.getMinutes()).padStart(2, "0");
  var ss = String(dateObj.getSeconds()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min}:${ss}`;
}

function cleanText(str) {
  return String(str || "")
    .replace(/[^\x00-\x7F]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function getErrorMessage(err) {
  if (!err) return "Unknown error.";
  return err.message || String(err);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
