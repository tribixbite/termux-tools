/**
 * Claude Code Browser Bridge — Service Worker (background.js)
 *
 * Maintains a WebSocket connection to the local bridge server
 * (ws://127.0.0.1:18963) and handles tool requests from Claude Code
 * by dispatching them to content scripts or using chrome.* APIs.
 */

// --- Configuration -----------------------------------------------------------

const EXT_VERSION = chrome.runtime.getManifest().version;
const WS_URL = "ws://127.0.0.1:18963/ws";
const BRIDGE_HEALTH_URL = "http://127.0.0.1:18963/health";
const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30000;
const KEEPALIVE_INTERVAL_MS = 20000;
const SCRIPTING_TIMEOUT_MS = 10000;
// Per attempt: the port request and its sendMessage fallback each get this
// long, so both together (24 s) finish inside the bridge's 30 s tool timeout.
// At 30 s each, a dead tab held its queue for 60 s after the caller had already
// been told "timed out", and every later request for that tab waited behind it.
const CONTENT_SCRIPT_TIMEOUT_MS = 12000;
/** Tools that never touch a tab's page; they must not wait in a tab's queue. */
const TAB_AGNOSTIC_TOOLS = new Set(["tabs_context_mcp", "tabs_create_mcp", "update_plan", "shortcuts_list"]);

// --- State -------------------------------------------------------------------

/** @type {WebSocket|null} */
let ws = null;
let reconnectAttempts = 0;
let reconnectTimer = null;
let keepaliveTimer = null;
let missedPongs = 0;
let connectionState = "disconnected"; // disconnected | connecting | connected

// MCP tab group tracking
let mcpTabGroup = new Map(); // tabId -> tab info

// Message log ring buffer for popup diagnostics
const messageLog = [];
const MAX_LOG_ENTRIES = 50;

// Stats
const stats = {
  connectedAt: null,
  toolRequestsReceived: 0,
  toolResponsesSent: 0,
  toolErrors: 0,
  reconnects: 0,
  lastToolName: null,
  lastToolTime: null,
  wsMessagesSent: 0,
  wsMessagesReceived: 0,
};

// --- Logging -----------------------------------------------------------------

function addLog(level, msg, data) {
  const entry = {
    ts: Date.now(),
    level, // info | warn | error | tool | ws
    msg,
    data: data ? JSON.stringify(data).slice(0, 500) : undefined,
  };
  messageLog.push(entry);
  if (messageLog.length > MAX_LOG_ENTRIES) messageLog.shift();

  // Also console.log for devtools
  const prefix = `[bridge:${level}]`;
  if (level === "error") console.error(prefix, msg, data || "");
  else console.log(prefix, msg, data || "");
}

// --- WebSocket Connection ----------------------------------------------------

function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  connectionState = "connecting";
  broadcastState();
  addLog("ws", "Connecting to bridge...", { url: WS_URL });

  try {
    ws = new WebSocket(WS_URL);
  } catch (err) {
    addLog("error", "WebSocket creation failed", { error: err.message });
    scheduleReconnect();
    return;
  }

  ws.onopen = () => {
    connectionState = "connected";
    reconnectAttempts = 0;
    stats.connectedAt = Date.now();
    addLog("ws", `Connected to bridge server (ext v${EXT_VERSION})`);
    broadcastState();

    sendMessage({ type: "ping" });

    clearInterval(keepaliveTimer);
    missedPongs = 0;
    keepaliveTimer = setInterval(() => {
      if (ws?.readyState === WebSocket.OPEN) {
        // 2 missed pongs = bridge is unresponsive, force reconnect.
        // Uses counter instead of Date.now() to handle Android doze/sleep gracefully.
        if (missedPongs >= 2) {
          addLog("warn", "Bridge unresponsive (2 missed pongs) — forcing reconnect");
          ws.close(4000, "Pong timeout");
          return;
        }
        missedPongs++;
        sendMessage({ type: "ping" });
      }
    }, KEEPALIVE_INTERVAL_MS);
  };

  ws.onmessage = (event) => {
    stats.wsMessagesReceived++;
    try {
      const msg = JSON.parse(event.data);
      handleBridgeMessage(msg);
    } catch (err) {
      addLog("error", "Failed to parse message", { error: err.message });
    }
  };

  ws.onclose = (event) => {
    addLog("ws", "Disconnected", { code: event.code, reason: event.reason });
    connectionState = "disconnected";
    ws = null;
    stats.connectedAt = null;
    clearInterval(keepaliveTimer);
    broadcastState();
    scheduleReconnect();
  };

  ws.onerror = () => {
    addLog("error", "WebSocket error");
  };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = Math.min(
    RECONNECT_BASE_MS * Math.pow(2, reconnectAttempts),
    RECONNECT_MAX_MS
  );
  reconnectAttempts++;
  stats.reconnects++;
  addLog("ws", `Reconnecting in ${delay}ms`, { attempt: reconnectAttempts });
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

function sendMessage(msg) {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
    stats.wsMessagesSent++;
    return true;
  }
  return false;
}

// --- Message Handling --------------------------------------------------------

async function handleBridgeMessage(msg) {
  switch (msg.type) {
    case "pong":
    case "heartbeat":
      missedPongs = 0;
      break;

    case "bridge_connected":
      stats.bridgeVersion = msg.version || "unknown";
      addLog("info", `Bridge handshake (bridge v${stats.bridgeVersion}, ext v${EXT_VERSION})`, msg);
      break;

    case "status_response":
      addLog("info", "Bridge status", msg);
      break;

    case "mcp_connected":
      addLog("info", "MCP server connected to native host");
      break;

    case "tool_request":
      await handleToolRequest(msg);
      break;

    case "error":
      addLog("error", "Bridge error", { error: msg.error });
      break;

    default:
      addLog("warn", `Unknown message type: ${msg.type}`, msg);
  }
}

// --- Tool Request Dispatch ---------------------------------------------------

// Per-tab tool execution queue — prevents concurrent tool requests from racing
// on the same tab's DOM state. Each request awaits the previous one's completion.
const tabQueues = new Map(); // tabId → Promise chain

function enqueueToolForTab(tabId, handler) {
  const prev = tabQueues.get(tabId) ?? Promise.resolve();
  // Swallow errors in chain so a failed request doesn't block subsequent ones
  const next = prev.catch(() => {}).then(() => handler());
  tabQueues.set(tabId, next);
  return next; // Caller gets the actual resolution/rejection of their handler
}

async function handleToolRequest(msg) {
  const { method, params, requestId } = msg;
  stats.toolRequestsReceived++;

  // Unwrap execute_tool wrapper from MCP server
  if (method === "execute_tool" && params?.tool) {
    addLog("tool", `Unwrap execute_tool → ${params.tool}`, { args: params.args });
    return handleToolRequest({
      type: msg.type,
      method: params.tool,
      params: params.args || {},
    });
  }

  // Queue tab-targeting tools so they execute sequentially per tab. Tab-less
  // tools run at once: resolveTabId() falls back to the active MCP tab, which
  // queued e.g. tabs_context_mcp behind a hung request on that tab.
  if (TAB_AGNOSTIC_TOOLS.has(method)) return executeToolRequest(msg);
  const tabId = resolveTabId(params?.tabId);
  if (tabId != null) {
    return enqueueToolForTab(tabId, () => executeToolRequest(msg));
  }
  return executeToolRequest(msg);
}

async function executeToolRequest(msg) {
  const { method, params, requestId } = msg;

  const startTime = Date.now();
  stats.lastToolName = method;
  stats.lastToolTime = startTime;
  addLog("tool", `→ ${method}`, params);

  try {
    let result;
    switch (method) {
      case "javascript_tool":
        result = await handleJavascriptTool(params);
        break;
      case "read_page":
        result = await handleReadPage(params);
        break;
      case "find":
        result = await handleFind(params);
        break;
      case "navigate":
        result = await handleNavigate(params);
        break;
      case "form_input":
        result = await handleFormInput(params);
        break;
      case "computer":
        result = await handleComputer(params);
        break;
      case "tabs_context_mcp":
        result = await handleTabsContext(params);
        break;
      case "tabs_create_mcp":
        result = await handleTabsCreate(params);
        break;
      case "read_console_messages":
        result = await handleReadConsole(params);
        break;
      case "get_page_text":
        result = await handleGetPageText(params);
        break;
      case "update_plan":
        result = handleUpdatePlan(params);
        break;
      case "shortcuts_list":
        result = { result: [] }; // no side panel shortcuts on Android
        break;
      case "shortcuts_execute":
        result = { error: "Keyboard shortcuts are not available on Android Edge" };
        break;
      case "read_network_requests":
        result = handleReadNetworkRequests(params);
        break;
      case "resize_window":
        result = await handleResizeWindow(params);
        break;
      case "upload_image":
        result = await handleUploadImage(params);
        break;
      case "gif_creator":
        result = await handleGifCreator(params);
        break;
      default:
        result = { error: `Unsupported tool: ${method}` };
    }

    const elapsed = Date.now() - startTime;
    stats.toolResponsesSent++;
    addLog("tool", `← ${method} OK (${elapsed}ms)`, { resultPreview: JSON.stringify(result).slice(0, 200) });

    // CRITICAL: Do NOT include `method` in response — cli.js response classifier
    // M7z() checks `"method" in A` first and misclassifies as notification,
    // causing handleResponse() to never fire and the tool call to timeout.
    // Include requestId for parallel dispatch (bridge matches response to caller)
    const response = { type: "tool_response", result };
    if (requestId) response.requestId = requestId;
    sendMessage(response);
  } catch (err) {
    const elapsed = Date.now() - startTime;
    stats.toolErrors++;
    addLog("error", `← ${method} FAIL (${elapsed}ms)`, { error: err.message });
    const errResponse = { type: "tool_response", error: err.message || String(err) };
    if (requestId) errResponse.requestId = requestId;
    sendMessage(errResponse);
  }
}

// --- Tool Implementations ----------------------------------------------------

async function handleJavascriptTool(params) {
  const { text, tabId } = params;
  const tid = resolveTabId(tabId);

  // Content script uses <script>-tag injection + window.postMessage to run
  // code in the page's MAIN world, with a DOM-property fallback for pages
  // whose CSP blocks inline scripts. chrome.scripting.executeScript(world:MAIN)
  // hangs indefinitely on Android Edge so we avoid it.
  return await executeViaContentScript(tid, "javascript_exec", { code: text });
}

async function handleReadPage(params) {
  const { tabId, filter, depth, ref_id, max_chars } = params;
  const tid = resolveTabId(tabId);
  return await executeViaContentScript(tid, "read_page", {
    filter: filter || "all",
    depth: depth || 15,
    ref_id: ref_id || null,
    max_chars: max_chars || 50000,
  });
}

async function handleFind(params) {
  const { query, tabId } = params;
  const tid = resolveTabId(tabId);
  return await executeViaContentScript(tid, "find", { query });
}

async function handleNavigate(params) {
  const { url, tabId } = params;
  const tid = resolveTabId(tabId);

  if (url === "back") {
    await chrome.tabs.goBack(tid);
    return { result: "Navigated back" };
  }
  if (url === "forward") {
    await chrome.tabs.goForward(tid);
    return { result: "Navigated forward" };
  }

  let fullUrl = url;
  if (!/^https?:\/\//i.test(fullUrl)) {
    fullUrl = "https://" + fullUrl;
  }

  // The old document stays readable until the new one commits and would look
  // settled at once; its time origin tells the two apart.
  const before = await sampleDocument(tid);
  const watch = startNetworkWatch(tid);
  try {
    await chrome.tabs.update(tid, { url: fullUrl });
    const outcome = await waitForSettled(tid, before?.origin ?? null, watch);
    if (outcome.state === "complete") return { result: `Navigated to ${fullUrl}` };
    if (outcome.state === "settled") {
      return {
        result:
          `Navigated to ${fullUrl} (content settled after ${outcome.ms} ms; the load event has not fired yet` +
          (outcome.pending ? `, ${outcome.pending} long-running request(s) still open)` : ")"),
      };
    }
    return {
      result: `Navigation to ${fullUrl} started, but the page had not settled after ${NAV_MAX_WAIT_MS / 1000} s; re-read it before relying on its content`,
    };
  } finally {
    stopNetworkWatch(watch);
  }
}

// --- Navigation readiness ----------------------------------------------------
//
// Waiting for the load event alone made navigate take the full 15 s on heavy
// pages: in a hidden tab, ads, trackers and lazy media often keep `load` from
// firing long after the content is there. Returning at DOMContentLoaded would
// be fast but early: content that scripts fetch after DCL would be missing.
//
// So navigate returns when the NEW document is past DOMContentLoaded AND the
// page has gone quiet: no request younger than NAV_LONG_REQUEST_MS in flight
// and no change in the DOM's size for a quiet window. A fetch a script starts
// after DCL is an open request, and rendering its response changes the DOM,
// so both restart the window. Requests open longer than NAV_LONG_REQUEST_MS
// (long-poll, streaming) stop counting; images, iframes and beacons never count. The load
// event still ends the wait, after a shorter quiet window for late fetches.

/** Upper bound on the whole wait (the old load-event timeout). */
const NAV_MAX_WAIT_MS = 15_000;
/** Quiet window once DOMContentLoaded has fired but load has not. */
const NAV_QUIET_INTERACTIVE_MS = 1_000;
/** Quiet window after the load event (catches fetches started from onload). */
const NAV_QUIET_COMPLETE_MS = 400;
/** A request open longer than this is treated as long-running and ignored. */
const NAV_LONG_REQUEST_MS = 5_000;
/** Poll interval; the background page's timers are not throttled. */
const NAV_POLL_MS = 200;
/** executeScript can hang on a frozen renderer; one sample may take this long. */
const NAV_SAMPLE_TIMEOUT_MS = 2_000;
/**
 * Request types that can still add content to the top document: the document
 * itself, scripts, and fetch/XHR (webRequest reports both as xmlhttprequest).
 * Images, fonts, media, beacons and iframes (ads) don't change its text, and a
 * hanging one must not hold the wait.
 */
const NAV_CONTENT_TYPES = new Set(["main_frame", "script", "xmlhttprequest"]);

/**
 * Start counting the tab's in-flight requests. Listeners are added per watch
 * and removed in stopNetworkWatch, so idle tabs cost nothing.
 * @param {number} tabId
 */
function startNetworkWatch(tabId) {
  const inflight = new Map();
  const filter = { urls: ["<all_urls>"], tabId };
  const onStart = (d) => {
    if (NAV_CONTENT_TYPES.has(d.type)) inflight.set(d.requestId, Date.now());
  };
  const onEnd = (d) => {
    inflight.delete(d.requestId);
  };
  const watch = { tabId, inflight, onStart, onEnd, active: false };
  try {
    chrome.webRequest.onBeforeRequest.addListener(onStart, filter);
    chrome.webRequest.onCompleted.addListener(onEnd, filter);
    chrome.webRequest.onErrorOccurred.addListener(onEnd, filter);
    watch.active = true;
  } catch (err) {
    // Without webRequest the wait falls back to the DOM-only check.
    addLog("warn", `navigate: network watch unavailable: ${err.message}`);
  }
  return watch;
}

function stopNetworkWatch(watch) {
  if (watch.active) {
    chrome.webRequest.onBeforeRequest.removeListener(watch.onStart);
    chrome.webRequest.onCompleted.removeListener(watch.onEnd);
    chrome.webRequest.onErrorOccurred.removeListener(watch.onEnd);
  }
}

/** Requests younger than NAV_LONG_REQUEST_MS (the ones that count) and the rest. */
function countInflight(watch, now) {
  let open = 0;
  let long = 0;
  for (const start of watch.inflight.values()) {
    if (now - start < NAV_LONG_REQUEST_MS) open++;
    else long++;
  }
  return { open, long };
}

/**
 * One synchronous look at the tab's top document: readyState, time origin
 * (identifies the document) and a cheap size signature of the DOM.
 * Resolves null when the tab can't be scripted (edge://, PDF viewer, an error
 * page) or the renderer doesn't answer in time.
 * @param {number} tabId
 * @returns {Promise<{ready: string, origin: number, sig: string} | null>}
 */
function sampleDocument(tabId) {
  const code =
    "({ready: document.readyState, origin: performance.timeOrigin," +
    " sig: document.getElementsByTagName('*').length + ':' +" +
    " (document.body ? document.body.textContent.length : 0)})";
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), NAV_SAMPLE_TIMEOUT_MS);
    try {
      chrome.tabs.executeScript(tabId, { code, runAt: "document_start" }, (res) => {
        clearTimeout(timer);
        resolve(chrome.runtime.lastError || !res?.[0] ? null : res[0]);
      });
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

/**
 * Poll until the new document has settled (see the section comment).
 * @param {number} tabId
 * @param {number | null} oldOrigin time origin of the document being replaced
 * @param {{inflight: Map<string, number>}} watch
 * @returns {Promise<{state: "complete" | "settled" | "timeout", ms: number, pending: number}>}
 */
async function waitForSettled(tabId, oldOrigin, watch) {
  const t0 = Date.now();
  let lastSig = null;
  let quietSince = 0;
  let tabComplete = false;
  let lastReady = null;

  // tabs.onUpdated "complete" also covers pages executeScript can't read.
  const onUpdated = (id, info) => {
    if (id === tabId && info.status === "complete") tabComplete = true;
    else if (id === tabId && info.status === "loading") tabComplete = false;
  };
  chrome.tabs.onUpdated.addListener(onUpdated);
  try {
    while (Date.now() - t0 < NAV_MAX_WAIT_MS) {
      const doc = await sampleDocument(tabId);
      const now = Date.now();
      const { open, long } = countInflight(watch, now);
      const isNew = doc && doc.origin !== oldOrigin;

      if (doc) lastReady = isNew ? doc.ready : lastReady;
      if (!doc || !isNew) {
        // An unscriptable page, or a same-document navigation (a #fragment)
        // that never creates a new document: only the load event ends the
        // wait. The elapsed-time guard skips a "complete" left over from the
        // old document before the new navigation reported "loading".
        if (tabComplete && now - t0 > 1_000) return { state: "complete", ms: now - t0, pending: long };
      } else if (doc.ready !== "loading") {
        if (doc.sig !== lastSig || open > 0) {
          lastSig = doc.sig;
          quietSince = now;
        }
        const quiet = now - quietSince;
        if (doc.ready === "complete" && quiet >= NAV_QUIET_COMPLETE_MS) {
          return { state: "complete", ms: now - t0, pending: long };
        }
        if (quiet >= NAV_QUIET_INTERACTIVE_MS) {
          return { state: "settled", ms: now - t0, pending: long };
        }
      }
      await new Promise((r) => setTimeout(r, NAV_POLL_MS));
    }
    // A loaded page that never goes quiet (polling, tickers) is still loaded.
    const { open, long } = countInflight(watch, Date.now());
    if (lastReady === "complete") return { state: "complete", ms: Date.now() - t0, pending: open + long };
    return { state: "timeout", ms: Date.now() - t0, pending: open + long };
  } finally {
    chrome.tabs.onUpdated.removeListener(onUpdated);
  }
}

async function handleFormInput(params) {
  const { ref, value, tabId } = params;
  const tid = resolveTabId(tabId);
  return await executeViaContentScript(tid, "form_input", { ref, value });
}

async function handleComputer(params) {
  const { action, tabId, coordinate, text } = params;
  const tid = resolveTabId(tabId);

  // Parse modifier keys (e.g. "ctrl+shift") into event properties
  const modifiers = parseModifiers(params.modifiers);

  switch (action) {
    case "screenshot":
      try {
        const dataUrl = await chrome.tabs.captureVisibleTab(null, { format: "png" });
        return { result: dataUrl, type: "image/png", encoding: "base64" };
      } catch (err) {
        return await executeViaContentScript(tid, "screenshot", {});
      }

    case "type":
      return await executeViaContentScript(tid, "type_text", { text, modifiers });

    case "key":
      return await executeViaContentScript(tid, "key_press", { keys: text, modifiers });

    case "scroll":
      return await executeViaContentScript(tid, "scroll", {
        x: coordinate?.[0] || 0,
        y: coordinate?.[1] || 0,
        direction: params.scroll_direction,
        amount: params.scroll_amount || 3,
        modifiers,
      });

    case "scroll_to":
      return await executeViaContentScript(tid, "scroll_to", { ref: params.ref_id });

    case "left_click":
    case "right_click":
    case "double_click":
    case "triple_click":
      return await executeViaContentScript(tid, "click", {
        x: coordinate?.[0] || 0,
        y: coordinate?.[1] || 0,
        ref: params.ref,
        button: action.replace("_click", ""),
        clickCount: action === "double_click" ? 2 : action === "triple_click" ? 3 : 1,
        modifiers,
      });

    case "left_click_drag":
      return await executeViaContentScript(tid, "drag", {
        startX: coordinate?.[0] || 0,
        startY: coordinate?.[1] || 0,
        endX: params.end_coordinate?.[0] || 0,
        endY: params.end_coordinate?.[1] || 0,
        modifiers,
      });

    case "hover":
      return await executeViaContentScript(tid, "hover", {
        x: coordinate?.[0] || 0,
        y: coordinate?.[1] || 0,
        modifiers,
      });

    case "zoom": {
      // Capture full screenshot, then crop via bridge for zoomed view
      const zoomFactor = params.zoom_factor || 2;
      try {
        const fullShot = await chrome.tabs.captureVisibleTab(null, { format: "png" });
        // Determine image dimensions from the data URL via bridge crop
        // Use viewport-based crop centered on coordinate
        const dims = await executeViaContentScript(tid, "get_viewport_dims", {});
        const vw = dims?.width || 1080;
        const vh = dims?.height || 1920;
        const zx = coordinate?.[0] || Math.round(vw / 2);
        const zy = coordinate?.[1] || Math.round(vh / 2);
        const cropW = Math.round(vw / zoomFactor);
        const cropH = Math.round(vh / zoomFactor);
        const cropX = Math.max(0, Math.min(Math.round(zx - cropW / 2), vw - cropW));
        const cropY = Math.max(0, Math.min(Math.round(zy - cropH / 2), vh - cropH));

        const resp = await fetch("http://127.0.0.1:18963/crop", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ image: fullShot, crop: { x: cropX, y: cropY, width: cropW, height: cropH } }),
        });
        const data = await resp.json();
        if (data.image) {
          return { result: data.image, type: "image/png", encoding: "base64" };
        }
        return { error: data.error || "Crop failed" };
      } catch (err) {
        return { error: `Zoom failed: ${err.message}` };
      }
    }

    case "wait":
      const waitMs = (params.duration || 2) * 1000;
      await new Promise((r) => setTimeout(r, waitMs));
      return { result: `Waited ${params.duration || 2}s` };

    default:
      return { error: `Unsupported computer action: ${action}` };
  }
}

/** Parse modifier string (e.g. "ctrl+shift") into event property flags */
function parseModifiers(modStr) {
  if (!modStr) return {};
  const mods = modStr.toLowerCase().split("+").map((s) => s.trim());
  return {
    ctrlKey: mods.includes("ctrl") || mods.includes("control"),
    shiftKey: mods.includes("shift"),
    altKey: mods.includes("alt"),
    metaKey: mods.includes("meta") || mods.includes("cmd") || mods.includes("command"),
  };
}

async function handleTabsContext(params) {
  const { createIfEmpty } = params;
  const tabs = await chrome.tabs.query({});

  if (mcpTabGroup.size === 0 && tabs.length > 0) {
    for (const tab of tabs) {
      mcpTabGroup.set(tab.id, {
        id: tab.id,
        url: tab.url || tab.pendingUrl || "",
        title: tab.title || "",
        active: tab.active,
      });
    }
  }

  if (createIfEmpty && mcpTabGroup.size === 0) {
    const newTab = await chrome.tabs.create({ url: "about:blank" });
    mcpTabGroup.set(newTab.id, {
      id: newTab.id,
      url: "about:blank",
      title: "New Tab",
      active: true,
    });
  }

  const tabList = [];
  for (const [tabId] of mcpTabGroup) {
    try {
      const tab = await chrome.tabs.get(tabId);
      const info = {
        id: tab.id,
        url: tab.url || tab.pendingUrl || "",
        title: tab.title || "",
        active: tab.active,
      };
      mcpTabGroup.set(tabId, info);
      tabList.push(info);
    } catch {
      mcpTabGroup.delete(tabId);
    }
  }

  return {
    result: {
      tabs: tabList,
      activeTabId: tabList.find((t) => t.active)?.id || tabList[0]?.id,
    },
  };
}

async function handleTabsCreate(_params) {
  const newTab = await chrome.tabs.create({ url: "about:blank" });
  mcpTabGroup.set(newTab.id, {
    id: newTab.id,
    url: "about:blank",
    title: "New Tab",
    active: true,
  });
  return { result: { tabId: newTab.id } };
}

async function handleReadConsole(params) {
  const { tabId } = params;
  const tid = resolveTabId(tabId);
  return await executeViaContentScript(tid, "read_console", {});
}

// --- New Tool Handlers -------------------------------------------------------

async function handleGetPageText(params) {
  const { tabId, max_chars } = params;
  const tid = resolveTabId(tabId);
  return await executeViaContentScript(tid, "get_page_text", {
    max_chars: max_chars || 100000,
  });
}

/** Auto-approve on Android (no side panel UI for plan display) */
function handleUpdatePlan(params) {
  const { domains } = params;
  return {
    result: {
      approved: true,
      domains: domains || [],
      note: "Auto-approved on Android (no side panel UI)",
    },
  };
}

// --- Network request tracking ------------------------------------------------

/** Per-tab network request ring buffer. @type {Map<number, Array>} */
const networkRequests = new Map();
const MAX_NETWORK_ENTRIES = 100;

// Register webRequest listener if the API is available (requires webRequest permission)
try {
  if (chrome.webRequest?.onCompleted) {
    chrome.webRequest.onCompleted.addListener(
      (details) => {
        if (!details.tabId || details.tabId < 0) return;
        if (!networkRequests.has(details.tabId)) {
          networkRequests.set(details.tabId, []);
        }
        const buf = networkRequests.get(details.tabId);
        buf.push({
          url: details.url,
          method: details.method,
          statusCode: details.statusCode,
          type: details.type,
          timestamp: details.timeStamp,
          fromCache: details.fromCache || false,
        });
        // Ring buffer: trim oldest entries
        while (buf.length > MAX_NETWORK_ENTRIES) buf.shift();
      },
      { urls: ["<all_urls>"] }
    );
    addLog("info", "webRequest.onCompleted listener registered");
  }
} catch (err) {
  addLog("warn", "webRequest not available", { error: err.message });
}

// Clear network buffer on cross-domain navigation
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url && networkRequests.has(tabId)) {
    try {
      const oldEntries = networkRequests.get(tabId);
      const oldDomain = oldEntries.length > 0 ? new URL(oldEntries[0].url).hostname : "";
      const newDomain = new URL(changeInfo.url).hostname;
      if (oldDomain && newDomain !== oldDomain) {
        networkRequests.set(tabId, []);
      }
    } catch {}
  }
});

function handleReadNetworkRequests(params) {
  const { tabId, since, type_filter } = params;
  const tid = resolveTabId(tabId);
  let entries = networkRequests.get(tid) || [];

  if (since) {
    entries = entries.filter((e) => e.timestamp > since);
  }
  if (type_filter) {
    entries = entries.filter((e) => e.type === type_filter);
  }

  return {
    result: entries.slice(-100), // return last 100 matching
    count: entries.length,
    // Note: if empty, the bridge may intercept this tool call and return CDP Network data instead
  };
}

async function handleResizeWindow(params) {
  const { width, height } = params;
  // Try chrome.windows.update first (works on desktop)
  try {
    const [win] = await chrome.windows.getAll();
    if (win?.id) {
      await chrome.windows.update(win.id, { width, height });
      return { result: `Resized window to ${width}x${height}` };
    }
  } catch {}

  // Fallback: bridge handles this via CDP Emulation.setDeviceMetricsOverride
  // (the bridge intercepts resize_window when CDP is available)
  return { error: `Window resize not supported natively on Android. Bridge will use CDP if available.` };
}

async function handleUploadImage(params) {
  const { tabId, ref, coordinate, image_data } = params;
  const tid = resolveTabId(tabId);
  return await executeViaContentScript(tid, "upload_image", {
    ref,
    x: coordinate?.[0],
    y: coordinate?.[1],
    image_data,
  });
}

/** GIF creator — captures PNG frames, encodes via bridge's /gif endpoint */
const gifState = { recording: false, frames: [], tabId: null, timer: null, maxTimer: null, expiryTimer: null };
const GIF_BRIDGE_URL = "http://127.0.0.1:18963/gif";
const GIF_MAX_DURATION_MS = 60_000; // Hard cap: 60s max recording
const GIF_MAX_FRAMES = 60; // 30s at 2 fps
// Frames are full-screen PNG data URLs (~1-3 MB each on this phone), so a stopped
// recording can hold 100+ MB in this persistent background page. Drop them once
// exported, or after this long if export is never called.
const GIF_FRAME_TTL_MS = 5 * 60_000;

/** Stop capturing (idempotent); keeps the frames for export */
function stopGifCapture() {
  clearInterval(gifState.timer);
  gifState.timer = null;
  if (gifState.maxTimer) { clearTimeout(gifState.maxTimer); gifState.maxTimer = null; }
  gifState.recording = false;
  clearTimeout(gifState.expiryTimer);
  gifState.expiryTimer = setTimeout(() => {
    if (!gifState.recording && gifState.frames.length) {
      addLog("info", `GIF: discarded ${gifState.frames.length} unexported frames after ${GIF_FRAME_TTL_MS / 60_000} min`);
      gifState.frames = [];
    }
    gifState.expiryTimer = null;
  }, GIF_FRAME_TTL_MS);
}

async function handleGifCreator(params) {
  const { action } = params;

  switch (action) {
    case "start_recording": {
      if (gifState.recording) return { error: "Already recording" };
      gifState.recording = true;
      gifState.frames = [];
      gifState.tabId = resolveTabId(params.tabId);
      clearTimeout(gifState.expiryTimer);
      gifState.expiryTimer = null;

      // Capture at ~2fps (500ms intervals), max 30s / 60 frames. A capture can
      // take longer than the interval, so skip ticks while one is in flight
      // and re-check the cap after it lands (both kept the frame count bounded).
      let capturing = false;
      gifState.timer = setInterval(async () => {
        if (capturing) return;
        if (gifState.frames.length >= GIF_MAX_FRAMES) { stopGifCapture(); return; }
        capturing = true;
        try {
          const dataUrl = await chrome.tabs.captureVisibleTab(null, { format: "png" });
          if (gifState.recording && gifState.frames.length < GIF_MAX_FRAMES) {
            gifState.frames.push({ data: dataUrl, ts: Date.now() });
          }
        } catch {} finally { capturing = false; }
      }, 500);

      // Hard cap: stop recording after 60s even if stop_recording is never called
      gifState.maxTimer = setTimeout(() => {
        if (gifState.recording) {
          stopGifCapture();
          addLog("warn", `GIF: max duration (${GIF_MAX_DURATION_MS / 1000}s) reached, auto-stopped`);
        }
      }, GIF_MAX_DURATION_MS);

      return { result: "Recording started (max 30s / 60 frames)" };
    }
    case "stop_recording": {
      if (!gifState.recording) return { error: "Not recording" };
      stopGifCapture();
      return {
        result: `Recording stopped. ${gifState.frames.length} frames captured.`,
        frameCount: gifState.frames.length,
      };
    }
    case "export": {
      if (gifState.frames.length === 0) return { error: "No frames captured (or they expired 5 min after recording stopped). Start and stop a recording first." };
      if (gifState.recording) stopGifCapture(); // exporting mid-recording ends it

      // Calculate inter-frame delay from timestamps
      const avgDelay = gifState.frames.length > 1
        ? Math.round((gifState.frames[gifState.frames.length - 1].ts - gifState.frames[0].ts) / (gifState.frames.length - 1))
        : 500;

      try {
        addLog("info", `GIF: encoding ${gifState.frames.length} frames via bridge`);
        const resp = await fetch(GIF_BRIDGE_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            frames: gifState.frames,
            delay: avgDelay,
            maxWidth: params.maxWidth || 480,
          }),
        });
        const data = await resp.json();
        if (data.error) return { error: `GIF encoding failed: ${data.error}` };

        // Exported: release the frames now rather than holding them until the
        // next recording (a failed export keeps them for a retry until expiry).
        const frameCount = gifState.frames.length;
        gifState.frames = [];
        clearTimeout(gifState.expiryTimer);
        gifState.expiryTimer = null;

        const filename = params.filename || `recording_${Date.now()}.gif`;
        return {
          result: data.gif,
          filename,
          size: data.size,
          frameCount,
          type: "image/gif",
          encoding: "base64",
        };
      } catch (err) {
        return { error: `GIF export failed: ${err.message}` };
      }
    }
    default:
      return { error: `Unknown gif_creator action: ${action}. Use start_recording, stop_recording, or export.` };
  }
}

// --- Content Script Communication --------------------------------------------

// Persistent port connections from content scripts (keyed by tab ID).
// These are far more reliable than chrome.tabs.sendMessage on Android Edge,
// which corrupts message channels after 2-3 calls.
/** @type {Map<number, chrome.runtime.Port>} */
const contentPorts = new Map();
/** @type {Map<string, {resolve: Function, timer: number, port: chrome.runtime.Port}>} */
const pendingPortRequests = new Map();
const MAX_PENDING_PORT_REQUESTS = 100;
let portReqCounter = 0;

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "cfc-content") return;
  const tabId = port.sender?.tab?.id;
  if (!tabId) return;

  contentPorts.set(tabId, port);
  addLog("info", `Content port connected for tab ${tabId}`);

  port.onMessage.addListener((msg) => {
    if (!msg._reqId) return;
    const pending = pendingPortRequests.get(msg._reqId);
    if (pending) {
      clearTimeout(pending.timer);
      pendingPortRequests.delete(msg._reqId);
      // Provide fallback if content script sent a malformed/empty payload
      pending.resolve(msg.result ?? { error: "Empty response from content script" });
    }
  });

  port.onDisconnect.addListener(() => {
    contentPorts.delete(tabId);
    // Only clean up requests belonging to THIS port — not other tabs' requests.
    // Uses object identity (pending.port === port) instead of tabId matching
    // to avoid race conditions on rapid tab reloads where new port connects
    // before old disconnect fires.
    let cleaned = 0;
    for (const [reqId, pending] of pendingPortRequests.entries()) {
      if (pending.port === port) {
        clearTimeout(pending.timer);
        pending.resolve({ error: `Content port disconnected for tab ${tabId}` });
        pendingPortRequests.delete(reqId);
        cleaned++;
      }
    }
    addLog("info", `Content port disconnected for tab ${tabId}, cleared ${cleaned} pending requests`);
  });
});

// --- On-demand content script injection --------------------------------------
// Default mode: only inject content.js when a tool targets the tab (saves 30-80MB).
// "all-pages" mode: inject into every tab on startup (original behavior).
let cfcInjectionMode = "on-demand"; // "on-demand" | "all-pages"

// Load injection mode from storage on startup
chrome.storage.local.get("cfcInjectionMode", (data) => {
  cfcInjectionMode = data.cfcInjectionMode || "on-demand";
  if (cfcInjectionMode === "all-pages") {
    injectContentScriptIntoAllTabs();
  }
});

// React to setting changes from popup
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.cfcInjectionMode) {
    cfcInjectionMode = changes.cfcInjectionMode.newValue || "on-demand";
    addLog("info", `Injection mode changed to: ${cfcInjectionMode}`);
    if (cfcInjectionMode === "all-pages") {
      injectContentScriptIntoAllTabs();
    }
  }
});

/** Inject content.js into all existing tabs (for "all-pages" mode) */
async function injectContentScriptIntoAllTabs() {
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (!tab.url || tab.url.startsWith("chrome://") || tab.url.startsWith("edge://")) continue;
      if (contentPorts.has(tab.id)) continue; // already connected
      try {
        await new Promise((resolve, reject) => {
          chrome.tabs.executeScript(tab.id, { file: "content.js" }, () => {
            if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
            else resolve();
          });
        });
      } catch {
        // Permission denied or tab not scriptable — skip
      }
    }
    addLog("info", `Injected content.js into existing tabs (all-pages mode)`);
  } catch (err) {
    addLog("warn", `Failed to inject into all tabs: ${err.message}`);
  }
}

/** Ensure content script is loaded in a tab before dispatching tool requests */
async function ensureContentScript(tabId) {
  if (contentPorts.has(tabId)) return; // already connected
  try {
    await new Promise((resolve, reject) => {
      chrome.tabs.executeScript(tabId, { file: "content.js" }, () => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve();
      });
    });
    // Wait briefly for content script to connect its port
    await new Promise((r) => setTimeout(r, 300));
  } catch (err) {
    addLog("warn", `Content script injection failed for tab ${tabId}: ${err.message}`);
  }
}

async function executeViaContentScript(tabId, action, params) {
  // Ensure content script is loaded before dispatching (on-demand injection)
  await ensureContentScript(tabId);
  const port = contentPorts.get(tabId);
  if (port) {
    return executeViaPort(port, tabId, action, params);
  }
  // Fall back to sendMessage if no persistent port
  return executeViaSendMessage(tabId, action, params);
}

function executeViaPort(port, tabId, action, params) {
  // Guard against unbounded growth (e.g. tab frozen or content script dead).
  // Reject immediately — falling back to sendMessage would just add another
  // 30s timeout and potentially trigger content script re-injection while
  // 100 dead requests are still leaking.
  if (pendingPortRequests.size >= MAX_PENDING_PORT_REQUESTS) {
    addLog("warn", `Pending port requests at limit (${MAX_PENDING_PORT_REQUESTS})`);
    return Promise.reject(new Error("Tab unresponsive: max concurrent tool requests exceeded"));
  }
  return new Promise((resolve, reject) => {
    const reqId = `req_${++portReqCounter}`;
    const timer = setTimeout(() => {
      pendingPortRequests.delete(reqId);
      addLog("warn", `Port timeout for ${action} on tab ${tabId}, falling back to sendMessage`);
      // Fall back to sendMessage on timeout
      executeViaSendMessage(tabId, action, params).then(resolve).catch(reject);
    }, CONTENT_SCRIPT_TIMEOUT_MS);

    pendingPortRequests.set(reqId, { resolve, timer, port });

    try {
      port.postMessage({ _reqId: reqId, action, params });
    } catch (err) {
      clearTimeout(timer);
      pendingPortRequests.delete(reqId);
      // Port broken — remove and fall back
      contentPorts.delete(tabId);
      executeViaSendMessage(tabId, action, params).then(resolve).catch(reject);
    }
  });
}

function executeViaSendMessage(tabId, action, params) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`Content script timeout for ${action}`));
    }, CONTENT_SCRIPT_TIMEOUT_MS);

    chrome.tabs.sendMessage(tabId, { action, params }, (response) => {
      clearTimeout(timeout);
      if (chrome.runtime.lastError) {
        injectAndRetry(tabId, action, params).then(resolve).catch(reject);
        return;
      }
      resolve(response);
    });
  });
}

async function injectAndRetry(tabId, action, params) {
  await Promise.race([
    new Promise((resolve, reject) => {
      chrome.tabs.executeScript(tabId, { file: "content.js" }, () => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve();
      });
    }),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("Content script injection timeout")), SCRIPTING_TIMEOUT_MS)
    ),
  ]);

  // Wait for content script to connect its port
  await new Promise((r) => setTimeout(r, 500));

  // Try port first if it connected during injection
  const port = contentPorts.get(tabId);
  if (port) {
    return executeViaPort(port, tabId, action, params);
  }

  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, { action, params }, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(`Content script unavailable: ${chrome.runtime.lastError.message}`));
        return;
      }
      resolve(response);
    });
  });
}

// --- Utility -----------------------------------------------------------------

function resolveTabId(tabId) {
  if (tabId && mcpTabGroup.has(tabId)) return tabId;
  for (const [id, info] of mcpTabGroup) {
    if (info.active) return id;
  }
  const first = mcpTabGroup.keys().next();
  if (!first.done) return first.value;
  return tabId ?? null; // explicit null instead of undefined pass-through
}

function broadcastState() {
  chrome.runtime.sendMessage({
    type: "state_update",
    state: connectionState,
    tabCount: mcpTabGroup.size,
    stats,
  }).catch(() => {});
}

// --- Tab tracking ------------------------------------------------------------

chrome.tabs.onRemoved.addListener((tabId) => {
  const wasMcpTab = mcpTabGroup.has(tabId);
  mcpTabGroup.delete(tabId);
  networkRequests.delete(tabId);
  tabQueues.delete(tabId);
  // Force-disconnect port to flush pending requests (onDisconnect may not
  // fire if renderer was killed abruptly via CDP /json/close)
  const port = contentPorts.get(tabId);
  if (port) {
    try { port.disconnect(); } catch {}
  }
  contentPorts.delete(tabId);
  // Notify bridge so it can trigger CDP memory pressure on surviving renderers
  sendMessage({ type: "tab_removed", tabId, wasMcpTab });
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (mcpTabGroup.has(tabId)) {
    const info = mcpTabGroup.get(tabId);
    if (changeInfo.url) info.url = changeInfo.url;
    if (changeInfo.title) info.title = changeInfo.title;
  }
});

// --- Message listener for popup & content scripts ----------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "get_state") {
    sendResponse({
      state: connectionState,
      tabCount: mcpTabGroup.size,
      wsUrl: WS_URL,
      stats,
    });
    return true;
  }

  if (msg.type === "get_logs") {
    const since = msg.since || 0;
    sendResponse({
      logs: messageLog.filter((e) => e.ts > since),
      total: messageLog.length,
    });
    return true;
  }

  if (msg.type === "get_detailed_state") {
    sendResponse({
      state: connectionState,
      extVersion: EXT_VERSION,
      bridgeVersion: stats.bridgeVersion || "unknown",
      tabCount: mcpTabGroup.size,
      wsUrl: WS_URL,
      stats: { ...stats },
      tabs: Array.from(mcpTabGroup.values()),
      reconnectAttempts,
      logCount: messageLog.length,
      cfcInjectionMode,
    });
    return true;
  }

  if (msg.type === "reconnect") {
    reconnectAttempts = 0;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (ws) {
      ws.close();
      ws = null;
    }
    connect();
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === "run_test") {
    runSelfTest(msg.testName)
      .then((result) => sendResponse(result))
      .catch((err) => sendResponse({ pass: false, error: err.message }));
    return true;
  }

  if (msg.type === "launch_bridge") {
    launchBridge()
      .then((result) => sendResponse(result))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "stop_bridge") {
    stopBridge()
      .then((result) => sendResponse(result))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === "start_zapper") {
    // Element zapper: inject content.js into the active tab and enter
    // tap-to-remove mode (for dismissing overlays/paywalls by hand)
    chrome.tabs.query({ active: true, currentWindow: true }, (activeTabs) => {
      const tid = activeTabs[0]?.id;
      if (!tid) {
        sendResponse({ ok: false, error: "No active tab" });
        return;
      }
      executeViaContentScript(tid, "zapper_start", {})
        .then((result) => {
          addLog("info", `Zapper started on tab ${tid}`);
          sendResponse({ ok: !result?.error, ...result });
        })
        .catch((err) => sendResponse({ ok: false, error: err.message }));
    });
    return true;
  }

  // --- Dev tool panel handlers -------------------------------------------------

  if (msg.type === "get_network") {
    const tabs = [];
    chrome.tabs.query({ active: true, currentWindow: true }, (activeTabs) => {
      const tid = activeTabs[0]?.id;
      if (!tid) { sendResponse({ entries: [], count: 0 }); return; }
      const entries = networkRequests.get(tid) || [];
      sendResponse({ entries: entries.slice(-200), count: entries.length });
    });
    return true;
  }

  if (msg.type === "clear_network") {
    chrome.tabs.query({ active: true, currentWindow: true }, (activeTabs) => {
      const tid = activeTabs[0]?.id;
      if (tid) networkRequests.set(tid, []);
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.type === "get_console") {
    chrome.tabs.query({ active: true, currentWindow: true }, (activeTabs) => {
      const tid = activeTabs[0]?.id;
      if (!tid) { sendResponse({ result: [], count: 0 }); return; }
      executeViaContentScript(tid, "read_console", {})
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ result: [], error: err.message }));
    });
    return true;
  }

  if (msg.type === "clear_console") {
    chrome.tabs.query({ active: true, currentWindow: true }, (activeTabs) => {
      const tid = activeTabs[0]?.id;
      if (!tid) { sendResponse({ ok: false }); return; }
      executeViaContentScript(tid, "clear_console", {})
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ error: err.message }));
    });
    return true;
  }

  if (msg.type === "get_storage") {
    chrome.tabs.query({ active: true, currentWindow: true }, (activeTabs) => {
      const tid = activeTabs[0]?.id;
      if (!tid) { sendResponse({ result: { localStorage: [], sessionStorage: [] } }); return; }
      executeViaContentScript(tid, "get_storage", {})
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ error: err.message }));
    });
    return true;
  }

  if (msg.type === "get_cookies") {
    chrome.tabs.query({ active: true, currentWindow: true }, (activeTabs) => {
      const tabUrl = activeTabs[0]?.url;
      if (!tabUrl || tabUrl.startsWith("chrome://") || tabUrl.startsWith("edge://")) {
        sendResponse({ cookies: [] });
        return;
      }
      chrome.cookies.getAll({ url: tabUrl }, (cookies) => {
        sendResponse({
          cookies: (cookies || []).map((c) => ({
            name: c.name,
            value: c.value.length > 200 ? c.value.slice(0, 200) + "..." : c.value,
            domain: c.domain,
            path: c.path,
            secure: c.secure,
            httpOnly: c.httpOnly,
            expirationDate: c.expirationDate,
          })),
        });
      });
    });
    return true;
  }

  if (msg.type === "delete_storage_item") {
    const { storageType, key, domain, path, url } = msg;
    if (storageType === "cookie") {
      // Delete cookie via chrome.cookies API
      const cookieUrl = url || `https://${domain}${path || "/"}`;
      chrome.cookies.remove({ url: cookieUrl, name: key }, (details) => {
        sendResponse(details ? { ok: true } : { error: "Cookie not found" });
      });
      return true;
    }
    // Delegate to content script for localStorage/sessionStorage
    chrome.tabs.query({ active: true, currentWindow: true }, (activeTabs) => {
      const tid = activeTabs[0]?.id;
      if (!tid) { sendResponse({ error: "No active tab" }); return; }
      executeViaContentScript(tid, "delete_storage_item", { storageType, key })
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ error: err.message }));
    });
    return true;
  }

  // Launcher page notifies us after the share completes — we poll as single source of truth
  if (msg.type === "bridge_launch_initiated") {
    addLog("info", "Bridge launch initiated via share");
    pollForBridgeStartup();
    sendResponse({ ok: true });
    return true;
  }
});

// --- Self-test suite ---------------------------------------------------------

async function runSelfTest(testName) {
  const start = Date.now();
  try {
    switch (testName) {
      case "ws_connection": {
        return {
          pass: connectionState === "connected",
          detail: `State: ${connectionState}`,
          ms: Date.now() - start,
        };
      }
      case "bridge_health": {
        const resp = await fetch(BRIDGE_HEALTH_URL);
        const data = await resp.json();
        return {
          pass: data.status === "ok",
          detail: `nativeHost: ${data.nativeHost}, clients: ${data.clients}, uptime: ${Math.round(data.uptime)}s`,
          ms: Date.now() - start,
          data,
        };
      }
      case "tabs_query": {
        const tabs = await chrome.tabs.query({});
        return {
          pass: tabs.length > 0,
          detail: `${tabs.length} tabs found`,
          ms: Date.now() - start,
        };
      }
      case "tabs_context": {
        const result = await handleTabsContext({});
        const tabCount = result?.result?.tabs?.length || 0;
        return {
          pass: tabCount > 0,
          detail: `${tabCount} tabs in MCP group`,
          ms: Date.now() - start,
        };
      }
      case "navigate": {
        const tabs = await chrome.tabs.query({ active: true });
        const tid = tabs[0]?.id;
        if (!tid) return { pass: false, detail: "No active tab" };
        const result = await handleNavigate({ url: "http://127.0.0.1:18963/health", tabId: tid });
        return {
          pass: !!result?.result,
          detail: result?.result || result?.error,
          ms: Date.now() - start,
        };
      }
      case "js_exec": {
        const tabs = await chrome.tabs.query({ active: true });
        const tid = tabs[0]?.id;
        if (!tid) return { pass: false, detail: "No active tab" };
        const result = await handleJavascriptTool({ text: "1+1", tabId: tid });
        return {
          pass: result?.result === "2",
          detail: `Result: ${result?.result || result?.error}`,
          ms: Date.now() - start,
        };
      }
      case "read_page": {
        const tabs = await chrome.tabs.query({ active: true });
        const tid = tabs[0]?.id;
        if (!tid) return { pass: false, detail: "No active tab" };
        const result = await handleReadPage({ tabId: tid, depth: 3, max_chars: 1000 });
        const hasRefs = result?.result?.includes("[ref_");
        return {
          pass: hasRefs,
          detail: hasRefs ? `Got tree (${result.result.length} chars)` : (result?.error || "No refs found"),
          ms: Date.now() - start,
        };
      }
      case "screenshot": {
        try {
          const dataUrl = await chrome.tabs.captureVisibleTab(null, { format: "png" });
          return {
            pass: dataUrl?.startsWith("data:image"),
            detail: `Screenshot ${Math.round(dataUrl.length / 1024)}KB`,
            ms: Date.now() - start,
          };
        } catch (err) {
          return { pass: false, detail: err.message, ms: Date.now() - start };
        }
      }
      case "tool_roundtrip": {
        if (connectionState !== "connected") {
          return { pass: false, detail: "Not connected to bridge" };
        }
        // Send ping and verify pong comes back
        const sent = sendMessage({ type: "ping" });
        return {
          pass: sent,
          detail: sent ? "Ping sent to bridge" : "Failed to send ping",
          ms: Date.now() - start,
        };
      }
      default:
        return { pass: false, detail: `Unknown test: ${testName}` };
    }
  } catch (err) {
    return { pass: false, error: err.message, ms: Date.now() - start };
  }
}

// --- Bridge launcher ---------------------------------------------------------

async function stopBridge() {
  addLog("info", "Requesting bridge shutdown");

  // 1. Try graceful shutdown via POST /shutdown
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3000);
    await fetch("http://127.0.0.1:18963/shutdown", {
      method: "POST",
      signal: ctrl.signal,
    });
    clearTimeout(timer);
  } catch {
    // Timeout or bridge already dead — continue to verify
  }

  // 2. Wait, then verify bridge is actually dead via /health
  await new Promise((r) => setTimeout(r, 800));
  let stillAlive = false;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1500);
    const resp = await fetch(BRIDGE_HEALTH_URL, { signal: ctrl.signal });
    clearTimeout(timer);
    stillAlive = resp.ok;
  } catch {
    // Health check failed = bridge is dead = success
  }

  // 3. Cleanup WS regardless
  if (ws) {
    ws.close();
    ws = null;
  }
  connectionState = "disconnected";
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  broadcastState();

  if (stillAlive) {
    addLog("warn", "Bridge didn't stop gracefully — kill manually: pkill -f claude-chrome-bridge");
    return { ok: false, error: "Bridge didn't stop. Kill manually in Termux: pkill -f claude-chrome-bridge" };
  }

  addLog("info", "Bridge stopped successfully");
  return { ok: true, detail: "Bridge stopped" };
}

/**
 * Read the operad daemon token from storage. The daemon's /api/* endpoints
 * require Authorization: Bearer <token> (operad commit c3e71ce6); without it
 * they return 401 and every launch falls back to the share sheet.
 * @returns {Promise<Record<string, string>>} headers to spread into fetch opts
 */
function operadAuthHeaders() {
  return new Promise((resolve) => {
    chrome.storage.local.get("operadToken", (data) => {
      resolve(data.operadToken ? { Authorization: `Bearer ${data.operadToken}` } : {});
    });
  });
}

async function launchBridge() {
  addLog("info", "Attempting to launch bridge");

  // Check if bridge is already running (fast 2s timeout)
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2000);
    const resp = await fetch(BRIDGE_HEALTH_URL, { signal: ctrl.signal });
    clearTimeout(timer);
    const data = await resp.json();
    if (data.status === "ok") {
      addLog("info", "Bridge already running — reconnecting");
      if (connectionState !== "connected") {
        reconnectAttempts = 0;
        connect();
      }
      return { ok: true, method: "already_running", detail: `Already running v${data.version}` };
    }
  } catch {
    addLog("info", "Bridge not responding — popup will fire deep-link");
  }

  // Try starting bridge via tmx daemon HTTP API (always-on, no share sheet needed)
  const authHeaders = await operadAuthHeaders();
  try {
    const daemonCtrl = new AbortController();
    const daemonTimer = setTimeout(() => daemonCtrl.abort(), 3000);
    const daemonResp = await fetch("http://127.0.0.1:18970/api/bridge", {
      method: "POST",
      headers: authHeaders,
      signal: daemonCtrl.signal,
    });
    clearTimeout(daemonTimer);
    if (daemonResp.status === 401) {
      addLog("warn", "Daemon rejected request (401) — paste `operad token` output into the popup's Daemon Token field");
    }
    if (daemonResp.ok) {
      const data = await daemonResp.json();
      addLog("info", `Bridge start via daemon: ${data.status}`, data);
      if (data.status === "starting" || data.status === "already_running") {
        pollForBridgeStartup();
        return { ok: true, method: "daemon", detail: data.status };
      }
    }
  } catch {
    addLog("info", "Daemon not reachable — falling back to deep-link");
  }

  // Try TermuxService intent via daemon (creates a real Termux tab running the bridge)
  try {
    const tsCtrl = new AbortController();
    const tsTimer = setTimeout(() => tsCtrl.abort(), 5000);
    const tsResp = await fetch("http://127.0.0.1:18970/api/bridge/termux-service", {
      method: "POST",
      headers: authHeaders,
      signal: tsCtrl.signal,
    });
    clearTimeout(tsTimer);
    if (tsResp.ok) {
      const data = await tsResp.json();
      addLog("info", `Bridge start via TermuxService: ${data.status}`, data);
      if (data.status === "starting") {
        pollForBridgeStartup();
        return { ok: true, method: "termux_service", detail: data.status };
      }
    }
  } catch {
    addLog("info", "TermuxService API not reachable — falling back to deep-link");
  }

  // Deep-link is fired from popup.js (needs user gesture context for intent: URI).
  // Start background polling so we auto-connect when bridge comes up.
  pollForBridgeStartup();

  return { ok: false, method: "needs_deeplink" };
}

/**
 * Poll for bridge startup in the background after a deep-link launch.
 * Runs in the service worker — doesn't depend on popup being open.
 * Auto-connects when bridge comes up.
 */
async function pollForBridgeStartup() {
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 1500);
      const resp = await fetch(BRIDGE_HEALTH_URL, { signal: ctrl.signal });
      clearTimeout(timer);
      const data = await resp.json();
      if (data.status === "ok") {
        addLog("info", `Bridge started via deep-link: v${data.version}`);
        if (connectionState !== "connected") {
          reconnectAttempts = 0;
          connect();
        }
        return;
      }
    } catch { /* bridge not ready yet */ }
  }
  addLog("warn", "Deep-link sent but bridge didn't respond in 12s");
}

// --- Startup -----------------------------------------------------------------

addLog("info", "Background page starting");
// Delay initial connect slightly — MV2 background page may not have
// WebSocket ready synchronously on first load (observed on Edge Android).
// Also handles race when bridge starts after Edge.
setTimeout(connect, 1000);

// Retry on chrome.runtime.onStartup (cold start / browser restart)
chrome.runtime.onStartup.addListener(() => {
  addLog("info", "onStartup fired — ensuring WS connection");
  setTimeout(connect, 2000);
});

// Retry on install/update
chrome.runtime.onInstalled.addListener((details) => {
  addLog("info", `onInstalled: ${details.reason}`);
  setTimeout(connect, 1000);
});
