// popup.js

var SCRAPER_STATE_KEY = "linkedin_scraper_state";
var state = null;

document.addEventListener("DOMContentLoaded", initPopup);

function initPopup() {
  bindClick("addBtn", addProfiles);
  bindClick("startBtn", () => sendCommand("START_SCRAPER"));
  bindClick("pauseBtn", () => sendCommand("PAUSE_SCRAPER"));
  bindClick("retryBtn", () => sendCommand("RETRY_FAILED"));
  bindClick("clearDoneBtn", () => sendCommand("CLEAR_COMPLETED"));
  bindClick("clearAllBtn", clearAll);
  bindClick("saveSettingsBtn", saveSettings);
  bindClick("clearLogsBtn", () => sendCommand("CLEAR_LOGS"));
  bindClick("resetBtn", resetExtension);

  document.getElementById("scrapeMode").addEventListener("change", updateSettingsInputs);
  document.getElementById("queueList").addEventListener("click", handleQueueAction);

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local" && changes[SCRAPER_STATE_KEY]) {
      state = changes[SCRAPER_STATE_KEY].newValue;
      render();
    }
  });

  refreshState();
}

function bindClick(id, handler) {
  document.getElementById(id).addEventListener("click", handler);
}

async function refreshState() {
  var response = await sendMessage({ action: "GET_STATE" });
  if (response.ok) {
    state = response.state;
    render();
  } else {
    setFeedback(response.error || "Could not load scraper state.", true);
  }
}

async function addProfiles() {
  var input = document.getElementById("profileInput");
  var text = input.value.trim();
  if (!text) {
    setFeedback("Paste one or more LinkedIn profile or company URLs first.", true);
    return;
  }

  var response = await sendMessage({ action: "ADD_PROFILES", text });
  if (!response.ok) {
    setFeedback(response.error || "Could not add profiles.", true);
    return;
  }

  var invalidText = response.invalid && response.invalid.length
    ? ` ${response.invalid.length} invalid.`
    : "";
  var duplicateText = response.duplicates && response.duplicates.length
    ? ` ${response.duplicates.length} duplicate.`
    : "";
  setFeedback(`${response.added.length} added.${duplicateText}${invalidText}`, Boolean(response.invalid && response.invalid.length));

  if (response.added.length) {
    input.value = "";
  }

  state = response.state;
  render();
}

async function clearAll() {
  var current = state || { items: [] };
  if (current.items.length && !confirm("Clear the whole queue and stop the scraper?")) {
    return;
  }
  await sendCommand("CLEAR_ALL");
}

async function resetExtension() {
  var confirmed = confirm("Reset the extension to a fresh state? This clears queue, logs, settings, and stored scraper data.");
  if (!confirmed) return;

  var response = await sendMessage({ action: "RESET_EXTENSION" });
  if (!response.ok) {
    setFeedback(response.error || "Reset failed.", true);
    return;
  }

  state = response.state;
  setFeedback("Extension reset.");
  document.getElementById("profileInput").value = "";
  render();
}

async function saveSettings() {
  var settings = getSettingsFromForm();
  var response = await sendMessage({ action: "SAVE_SETTINGS", settings });
  if (!response.ok) {
    setFeedback(response.error || "Could not save settings.", true);
    return;
  }

  state = response.state;
  setFeedback("Settings saved.");
  render();
}

async function handleQueueAction(event) {
  var button = event.target.closest("button[data-action]");
  if (!button) return;

  var action = button.dataset.action;
  var id = button.dataset.id;
  if (!id) return;

  if (action === "open") {
    var item = (state.items || []).find((entry) => entry.id === id);
    if (item) chrome.tabs.create({ url: item.profileUrl, active: true });
    return;
  }

  if (action === "remove" && !confirm("Remove this profile from the queue?")) {
    return;
  }

  var command = action === "requeue" ? "REQUEUE_ITEM" : "REMOVE_ITEM";
  var response = await sendMessage({ action: command, id });
  if (!response.ok) {
    setFeedback(response.error || "Queue action failed.", true);
    return;
  }

  state = response.state;
  setFeedback(response.state.status || "Done.");
  render();
}

async function sendCommand(action) {
  var response = await sendMessage({ action });
  if (!response.ok) {
    setFeedback(response.error || "Command failed.", true);
    return;
  }
  state = response.state;
  setFeedback(response.state.status || "Done.");
  render();
}

function sendMessage(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response || { ok: false, error: "No response from extension." });
    });
  });
}

function render() {
  var current = state || {
    running: false,
    status: "Idle",
    settings: {
      scrapeMode: "limit",
      postLimit: 30,
      delaySeconds: 2,
      retryCount: 1,
      performanceMode: false,
    },
    items: [],
    logs: [],
  };

  renderSettings(current.settings);
  var counts = getCounts(current.items);
  setText("statusText", current.status || "Idle");
  setText("queuedCount", counts.queued);
  setText("runningCount", counts.running);
  setText("doneCount", counts.done);
  setText("errorCount", counts.issues);
  setText("queueMeta", `${current.items.length} profile${current.items.length === 1 ? "" : "s"}`);
  setText("updatedAt", current.updatedAt ? `Updated ${formatTime(current.updatedAt)}` : "Not updated");

  var badge = document.getElementById("runBadge");
  badge.className = "badge";
  if (current.running) {
    badge.classList.add("running");
    badge.textContent = "Running";
  } else if (current.items.some((item) => item.status === "running")) {
    badge.classList.add("paused");
    badge.textContent = "Pausing";
  } else {
    badge.textContent = "Idle";
  }

  document.getElementById("startBtn").disabled = current.running || counts.queued === 0;
  document.getElementById("pauseBtn").disabled = !current.running;
  document.getElementById("retryBtn").disabled = counts.failed === 0;
  document.getElementById("clearDoneBtn").disabled = counts.done === 0;
  document.getElementById("clearAllBtn").disabled = current.items.length === 0;
  document.getElementById("clearLogsBtn").disabled = !current.logs || current.logs.length === 0;

  renderQueue(current.items);
  renderLogs(current.logs || []);
}

function renderSettings(settings) {
  var normalized = Object.assign({
    scrapeMode: "limit",
    postLimit: 30,
    delaySeconds: 2,
    retryCount: 1,
    performanceMode: false,
  }, settings || {});

  document.getElementById("scrapeMode").value = normalized.scrapeMode;
  document.getElementById("postLimit").value = normalized.postLimit;
  document.getElementById("delaySeconds").value = normalized.delaySeconds;
  document.getElementById("retryCount").value = normalized.retryCount;
  document.getElementById("performanceMode").checked = Boolean(normalized.performanceMode);
  updateSettingsInputs();

  var depth = normalized.scrapeMode === "all" ? "Until end" : `Latest ${normalized.postLimit}`;
  var mode = normalized.performanceMode ? "fast" : "normal";
  setText("settingsSummary", `${depth} | ${normalized.delaySeconds}s delay | ${normalized.retryCount} retry | ${mode}`);
}

function renderQueue(items) {
  var queueList = document.getElementById("queueList");
  queueList.innerHTML = "";

  if (!items.length) {
    queueList.appendChild(emptyNode("No profiles in the queue."));
    return;
  }

  items.forEach((item) => {
    var wrapper = document.createElement("div");
    wrapper.className = "queue-item";

    var body = document.createElement("div");
    var title = document.createElement("div");
    title.className = "queue-title";
    title.textContent = `${item.type === "person" ? "Person" : "Company"}: ${item.slug || item.profileUrl}`;

    var url = document.createElement("div");
    url.className = "queue-url";
    url.textContent = item.profileUrl;

    var message = document.createElement("div");
    message.className = "queue-message";
    message.textContent = getQueueMessage(item);

    body.appendChild(title);
    body.appendChild(url);
    body.appendChild(message);

    var side = document.createElement("div");
    side.className = "queue-side";

    var pill = document.createElement("span");
    pill.className = `status-pill ${item.status}`;
    pill.textContent = item.status.replace("_", " ");
    side.appendChild(pill);

    var actions = document.createElement("div");
    actions.className = "queue-actions";
    actions.appendChild(makeQueueButton("Open", "open", item.id));
    if (item.status !== "running") {
      if (item.status !== "queued") {
        actions.appendChild(makeQueueButton("Retry", "requeue", item.id));
      }
      actions.appendChild(makeQueueButton("Remove", "remove", item.id));
    }
    side.appendChild(actions);

    wrapper.appendChild(body);
    wrapper.appendChild(side);
    queueList.appendChild(wrapper);
  });
}

function makeQueueButton(label, action, id) {
  var button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.dataset.action = action;
  button.dataset.id = id;
  return button;
}

function renderLogs(logs) {
  var logList = document.getElementById("logList");
  logList.innerHTML = "";

  if (!logs.length) {
    logList.appendChild(emptyNode("No activity yet."));
    return;
  }

  logs.slice(0, 80).forEach((log) => {
    var row = document.createElement("div");
    row.className = "log-item";

    var time = document.createElement("span");
    time.className = "log-time";
    time.textContent = formatTime(log.time);

    var message = document.createElement("span");
    message.textContent = `${log.level.toUpperCase()}: ${log.message}`;

    row.appendChild(time);
    row.appendChild(message);
    logList.appendChild(row);
  });
}

function getCounts(items) {
  return items.reduce((counts, item) => {
    if (item.status === "queued") counts.queued++;
    if (item.status === "running") counts.running++;
    if (item.status === "done" || item.status === "no_posts") counts.done++;
    if (item.status === "error" || item.status === "skipped") {
      counts.issues++;
      counts.failed++;
    }
    return counts;
  }, {
    queued: 0,
    running: 0,
    done: 0,
    issues: 0,
    failed: 0,
  });
}

function getQueueMessage(item) {
  var pieces = [];
  if (item.message) pieces.push(item.message);
  if (item.posts) pieces.push(`${item.posts} posts`);
  if (item.attempts) pieces.push(`attempt ${item.attempts}`);
  if (item.filename) pieces.push(item.filename);
  return pieces.join(" | ") || "Queued";
}

function getSettingsFromForm() {
  return {
    scrapeMode: document.getElementById("scrapeMode").value,
    postLimit: document.getElementById("postLimit").value,
    delaySeconds: document.getElementById("delaySeconds").value,
    retryCount: document.getElementById("retryCount").value,
    performanceMode: document.getElementById("performanceMode").checked,
  };
}

function updateSettingsInputs() {
  var mode = document.getElementById("scrapeMode").value;
  document.getElementById("postLimit").disabled = mode === "all";
}

function setText(id, value) {
  document.getElementById(id).textContent = value;
}

function setFeedback(message, isError) {
  var feedback = document.getElementById("inputFeedback");
  feedback.textContent = message || "";
  feedback.classList.toggle("error", Boolean(isError));
}

function emptyNode(message) {
  var node = document.createElement("div");
  node.className = "empty";
  node.textContent = message;
  return node;
}

function formatTime(value) {
  if (!value) return "";
  var date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
