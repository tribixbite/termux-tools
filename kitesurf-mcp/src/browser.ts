/**
 * Browser session over CDP to a local Kitesurf engine, via puppeteer-core.
 *
 * Kitesurf ties all browser state to one CDP WebSocket: when the socket closes, its tabs are gone
 * (AGENTS.md, "The CDP WebSocket bounds the session"). This class therefore keeps one long-lived
 * connection for the lifetime of the MCP server and reconnects (with an empty tab list) if the
 * engine restarts.
 */

import { writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { mkdirSync } from "node:fs";
// Types only: puppeteer-core itself is loaded on first connect (see connect()).
import type {
  Browser,
  ConsoleMessage,
  KeyInput,
  Page,
  PuppeteerLifeCycleEvent,
} from "puppeteer-core";
import { kitesurfHome, start, status, type Log, type StartOptions } from "./runtime.ts";

/** Longest side of a saved screenshot, in pixels (callers require < 2000). */
export const MAX_SCREENSHOT_SIDE = 1999;
/** Largest saved screenshot file, in bytes (callers require < 4 MB). */
export const MAX_SCREENSHOT_BYTES = 4 * 1000 * 1000 - 1;
/** Console messages kept per tab. */
const CONSOLE_BUFFER = 200;

/** Public description of a tab. */
export interface TabInfo {
  /** Stable small integer id, used by every tool's `tabId`. */
  id: number;
  url: string;
  title: string;
  active: boolean;
}

/** One captured console message. */
export interface ConsoleEntry {
  type: string;
  text: string;
  /** ms since epoch. */
  time: number;
}

/** Result of {@link KitesurfBrowser.screenshot}. */
export interface ScreenshotResult {
  path: string;
  format: "png" | "jpeg";
  width: number;
  height: number;
  bytes: number;
  /** True when a full-page capture was cut at {@link MAX_SCREENSHOT_SIDE}. */
  truncated: boolean;
  /** The file's content, for callers that return the image inline. */
  data: Buffer;
}

/** Options for {@link KitesurfBrowser.readPage}. */
export interface ReadPageOptions {
  /** `interactive` lists only links, buttons, inputs and other actionable elements. */
  filter?: "all" | "interactive";
  /** Maximum nesting depth of the outline. Default 25. */
  maxDepth?: number;
  /** Truncate the outline to this many characters. Default 30 000. */
  maxChars?: number;
}

/** A tab and its console buffer. */
interface TabState {
  page: Page;
  console: ConsoleEntry[];
}

/**
 * In-page walker shared by read_page and find. It stores element references in a Map on the
 * global object under a registered symbol (no DOM mutation), so a later click by `ref` resolves
 * the same element. Serialised with Function.prototype.toString and run through Runtime.evaluate.
 */
/** Arguments of {@link pageOutline}. */
interface OutlineArgs {
  mode: "outline" | "find";
  interactiveOnly: boolean;
  maxDepth: number;
  query: string;
}

const pageOutline = (args: OutlineArgs): string => {
  const key = Symbol.for("kitesurf-mcp.refs");
  const store = globalThis as unknown as Record<symbol, { next: number; map: Map<string, Element> }>;
  const refs = (store[key] ??= { next: 1, map: new Map() });
  const refFor = (element: Element): string => {
    for (const [ref, known] of refs.map) if (known === element) return ref;
    const ref = `e${refs.next++}`;
    refs.map.set(ref, element);
    return ref;
  };
  const INTERACTIVE = new Set(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "SUMMARY", "DETAILS", "LABEL"]);
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "META", "LINK", "HEAD"]);
  const LANDMARKS: Record<string, string> = {
    NAV: "navigation", MAIN: "main", HEADER: "banner", FOOTER: "contentinfo", ASIDE: "complementary",
    FORM: "form", SECTION: "region", ARTICLE: "article", UL: "list", OL: "list", LI: "listitem",
    TABLE: "table", TR: "row", TD: "cell", TH: "columnheader", IMG: "img", DIALOG: "dialog",
    H1: "heading", H2: "heading", H3: "heading", H4: "heading", H5: "heading", H6: "heading",
    A: "link", BUTTON: "button", SELECT: "combobox", TEXTAREA: "textbox", P: "paragraph",
  };
  const isInteractive = (el: Element): boolean =>
    INTERACTIVE.has(el.tagName) ||
    el.hasAttribute("onclick") ||
    ["button", "link", "checkbox", "radio", "tab", "menuitem", "switch", "textbox", "combobox"].includes(
      el.getAttribute("role") ?? "",
    ) ||
    (el.getAttribute("tabindex") ?? "-1") !== "-1" ||
    el.getAttribute("contenteditable") === "true";
  const isHidden = (el: Element): boolean => {
    if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true") return true;
    try {
      const style = getComputedStyle(el);
      return style.display === "none" || style.visibility === "hidden";
    } catch {
      return false;
    }
  };
  const clean = (text: string | null | undefined, max = 120): string => {
    const value = (text ?? "").replace(/\s+/g, " ").trim();
    return value.length > max ? `${value.slice(0, max - 1)}…` : value;
  };
  const roleOf = (el: Element): string => {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit;
    if (el.tagName === "INPUT") {
      const type = (el.getAttribute("type") ?? "text").toLowerCase();
      if (["checkbox", "radio"].includes(type)) return type;
      if (["submit", "button", "reset", "image"].includes(type)) return "button";
      return type === "search" ? "searchbox" : "textbox";
    }
    return LANDMARKS[el.tagName] ?? el.tagName.toLowerCase();
  };
  const nameOf = (el: Element): string => {
    const aria = el.getAttribute("aria-label") ?? el.getAttribute("alt") ?? el.getAttribute("title");
    if (aria) return clean(aria);
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      const input = el as HTMLInputElement;
      return clean(input.placeholder || input.name || "");
    }
    if (isInteractive(el) || /^H[1-6]$/.test(el.tagName)) return clean((el as HTMLElement).innerText ?? el.textContent);
    return "";
  };
  const describe = (el: Element): string => {
    const parts = [roleOf(el)];
    const name = nameOf(el);
    if (name) parts.push(JSON.stringify(name));
    if (/^H[1-6]$/.test(el.tagName)) parts.push(`level=${el.tagName[1]}`);
    if (el.tagName === "A" && el.getAttribute("href")) parts.push(`href=${clean(el.getAttribute("href"), 100)}`);
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT") {
      const input = el as HTMLInputElement;
      if (input.type === "checkbox" || input.type === "radio") parts.push(`checked=${input.checked}`);
      else if (input.value) parts.push(`value=${JSON.stringify(clean(input.value, 80))}`);
    }
    if (el.id) parts.push(`#${el.id}`);
    return `${parts.join(" ")} [ref=${refFor(el)}]`;
  };

  const lines: string[] = [];
  if (args.mode === "find") {
    const needle = args.query.toLowerCase();
    for (const el of Array.from(document.querySelectorAll("*"))) {
      if (SKIP.has(el.tagName) || isHidden(el)) continue;
      const haystack = [
        el.getAttribute("aria-label"), el.getAttribute("placeholder"), el.getAttribute("title"),
        el.getAttribute("alt"), el.getAttribute("name"), el.id,
        isInteractive(el) || /^H[1-6]$/.test(el.tagName) ? (el as HTMLElement).innerText : null,
      ].join(" ").toLowerCase();
      if (haystack.includes(needle)) lines.push(describe(el));
      if (lines.length >= 50) break;
    }
    return lines.join("\n");
  }

  const walk = (el: Element, depth: number): void => {
    if (SKIP.has(el.tagName) || isHidden(el) || depth > args.maxDepth) return;
    const interactive = isInteractive(el);
    const notable = interactive || el.tagName in LANDMARKS || el.hasAttribute("role");
    let childDepth = depth;
    if (args.interactiveOnly ? interactive : notable) {
      lines.push(`${"  ".repeat(depth)}- ${describe(el)}`);
      childDepth = depth + 1;
    }
    // Text directly inside a structural element that is not itself described by its name.
    if (!args.interactiveOnly && !interactive && !/^H[1-6]$/.test(el.tagName)) {
      for (const node of Array.from(el.childNodes)) {
        if (node.nodeType === 3) {
          const text = clean(node.textContent, 200);
          if (text) lines.push(`${"  ".repeat(childDepth)}- text ${JSON.stringify(text)}`);
        }
      }
    }
    if (interactive && el.tagName !== "FORM") return;
    for (const child of Array.from(el.children)) walk(child, childDepth);
  };
  if (document.body) walk(document.body, 0);
  return lines.join("\n");
};

/** Reads the pixel size from a PNG header. */
const pngSize = (data: Buffer): { width: number; height: number } => ({
  width: data.readUInt32BE(16),
  height: data.readUInt32BE(20),
});

/** Long-lived CDP session to Kitesurf with numbered tabs. */
export class KitesurfBrowser {
  private browser: Browser | null = null;
  private connecting: Promise<Browser> | null = null;
  private readonly tabs = new Map<number, TabState>();
  private nextTabId = 1;
  private activeTabId: number | null = null;

  /**
   * @param startOptions how to start the engine when it is not running
   * @param autoStart start the engine on first use instead of failing
   * @param log progress logger (stderr in the MCP server)
   */
  constructor(
    private readonly startOptions: StartOptions = {},
    private readonly autoStart = true,
    private readonly log: Log = () => {},
  ) {}

  /** Returns a connected Browser, starting the engine and connecting on first use. */
  async connect(): Promise<Browser> {
    if (this.browser?.connected) return this.browser;
    this.connecting ??= (async () => {
      try {
        const current = await status(this.startOptions.port);
        const ready = current.healthy
          ? current
          : this.autoStart
            ? await start(this.startOptions, this.log)
            : null;
        if (!ready) throw new Error(`kitesurf is not running on :${current.port}; call kitesurf_start`);
        // Loaded here rather than at the top: every Claude Code session starts this server, and
        // puppeteer-core adds ~20 MB to each, also in sessions that never open a page.
        const { default: puppeteer } = await import("puppeteer-core");
        const browser = await puppeteer.connect({
          browserWSEndpoint: ready.browserWSEndpoint,
          defaultViewport: null,
          protocolTimeout: 120_000,
        });
        browser.on("disconnected", () => {
          this.log("CDP connection closed; tabs are gone");
          this.browser = null;
          this.tabs.clear();
          this.activeTabId = null;
        });
        this.browser = browser;
        for (const page of await browser.pages()) this.adopt(page);
        return browser;
      } finally {
        this.connecting = null;
      }
    })();
    return this.connecting;
  }

  /** Whether this session holds a live CDP connection. */
  isConnected(): boolean {
    return this.browser?.connected === true;
  }

  /** Disconnects; Kitesurf then discards every tab of this session. */
  async disconnect(): Promise<void> {
    if (this.browser?.connected) await this.browser.disconnect();
    this.browser = null;
    this.tabs.clear();
    this.activeTabId = null;
  }

  /** Registers a page under a new id and starts buffering its console. */
  private adopt(page: Page): number {
    for (const [id, tab] of this.tabs) if (tab.page === page) return id;
    const id = this.nextTabId++;
    const state: TabState = { page, console: [] };
    page.on("console", (message: ConsoleMessage) => {
      state.console.push({ type: message.type(), text: message.text(), time: Date.now() });
      if (state.console.length > CONSOLE_BUFFER) state.console.shift();
    });
    page.on("pageerror", (error: unknown) => {
      const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      state.console.push({ type: "pageerror", text, time: Date.now() });
      if (state.console.length > CONSOLE_BUFFER) state.console.shift();
    });
    page.on("close", () => {
      this.tabs.delete(id);
      if (this.activeTabId === id) this.activeTabId = this.tabs.keys().next().value ?? null;
    });
    this.tabs.set(id, state);
    this.activeTabId ??= id;
    return id;
  }

  /** Resolves a tab (default: the active one, creating a tab when there is none). */
  private async tab(tabId?: number): Promise<{ id: number; state: TabState }> {
    await this.connect();
    if (tabId !== undefined) {
      const state = this.tabs.get(tabId);
      if (!state) throw new Error(`no tab ${tabId}; open tabs: ${[...this.tabs.keys()].join(", ") || "none"}`);
      return { id: tabId, state };
    }
    if (this.activeTabId !== null) return { id: this.activeTabId, state: this.tabs.get(this.activeTabId)! };
    const id = await this.newTab();
    return { id, state: this.tabs.get(id)! };
  }

  /** Opens a tab, optionally navigating it, and makes it active. */
  async newTab(url?: string, timeoutMs = 45_000): Promise<number> {
    const browser = await this.connect();
    const id = this.adopt(await browser.newPage());
    this.activeTabId = id;
    if (url) await this.navigate(url, { tabId: id, timeoutMs });
    return id;
  }

  /** Lists open tabs. */
  async listTabs(): Promise<TabInfo[]> {
    await this.connect();
    const tabs: TabInfo[] = [];
    for (const [id, { page }] of this.tabs) {
      let title = "";
      try {
        title = await page.title();
      } catch {
        // A page mid-navigation can refuse evaluation; leave the title empty.
      }
      tabs.push({ id, url: page.url(), title, active: id === this.activeTabId });
    }
    return tabs;
  }

  /** Makes a tab the default target of later calls. */
  async selectTab(tabId: number): Promise<void> {
    await this.tab(tabId);
    this.activeTabId = tabId;
  }

  /** Closes a tab. */
  async closeTab(tabId: number): Promise<void> {
    const { state } = await this.tab(tabId);
    await state.page.close();
    this.tabs.delete(tabId);
    if (this.activeTabId === tabId) this.activeTabId = this.tabs.keys().next().value ?? null;
  }

  /**
   * Navigates a tab to a URL, or through its history with `back` / `forward` / `reload`.
   * @returns final URL, title and HTTP status (null when the engine reports none)
   */
  async navigate(
    url: string,
    options: { tabId?: number; waitUntil?: PuppeteerLifeCycleEvent; timeoutMs?: number } = {},
  ): Promise<{ tabId: number; url: string; title: string; status: number | null }> {
    const { id, state } = await this.tab(options.tabId);
    const { page } = state;
    const wait = { waitUntil: options.waitUntil ?? "load", timeout: options.timeoutMs ?? 45_000 } as const;
    let response;
    if (url === "back") response = await page.goBack(wait);
    else if (url === "forward") response = await page.goForward(wait);
    else if (url === "reload") response = await page.reload(wait);
    else {
      const target = /^[a-z][a-z0-9+.-]*:/i.test(url) ? url : `https://${url}`;
      response = await page.goto(target, wait);
    }
    return { tabId: id, url: page.url(), title: await page.title(), status: response?.status() ?? null };
  }

  /** Returns the page's rendered text (`document.body.innerText`), truncated. */
  async getText(tabId?: number, maxChars = 50_000): Promise<{ url: string; title: string; text: string; truncated: boolean }> {
    const { state } = await this.tab(tabId);
    const text = await state.page.evaluate(() => document.body?.innerText ?? document.documentElement?.textContent ?? "");
    return {
      url: state.page.url(),
      title: await state.page.title(),
      text: text.slice(0, maxChars),
      truncated: text.length > maxChars,
    };
  }

  /** Returns an indented outline of the page with `ref` ids usable by click/type/scroll. */
  async readPage(tabId?: number, options: ReadPageOptions = {}): Promise<{ url: string; title: string; outline: string; truncated: boolean }> {
    const { state } = await this.tab(tabId);
    const outline = await state.page.evaluate(pageOutline, {
      mode: "outline" as const,
      interactiveOnly: options.filter === "interactive",
      maxDepth: options.maxDepth ?? 25,
      query: "",
    });
    const max = options.maxChars ?? 30_000;
    return {
      url: state.page.url(),
      title: await state.page.title(),
      outline: outline.slice(0, max),
      truncated: outline.length > max,
    };
  }

  /** Lists up to 50 visible elements whose text, label, placeholder, name or id contains `query`. */
  async find(query: string, tabId?: number): Promise<string> {
    const { state } = await this.tab(tabId);
    return state.page.evaluate(pageOutline, { mode: "find" as const, interactiveOnly: false, maxDepth: 0, query });
  }

  /** Returns the viewport-relative centre of a ref'd element after scrolling it into view. */
  private async refCenter(page: Page, ref: string): Promise<{ x: number; y: number }> {
    const point = await page.evaluate((target: string) => {
      const refs = (globalThis as unknown as Record<symbol, { map: Map<string, Element> } | undefined>)[
        Symbol.for("kitesurf-mcp.refs")
      ];
      const element = refs?.map.get(target);
      if (!element || !element.isConnected) return null;
      element.scrollIntoView({ block: "center", inline: "center" });
      const rect = element.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }, ref);
    if (!point) throw new Error(`ref ${ref} is unknown or detached; call read_page or find again`);
    return point;
  }

  /** Clicks a CSS selector, a ref from read_page/find, or viewport coordinates. */
  async click(target: { selector?: string; ref?: string; x?: number; y?: number; tabId?: number; button?: "left" | "right" | "middle"; clickCount?: number }): Promise<string> {
    const { state } = await this.tab(target.tabId);
    const { page } = state;
    const options = { button: target.button ?? "left", count: target.clickCount ?? 1 } as const;
    if (target.selector) {
      await page.click(target.selector, options);
      return `clicked ${target.selector}`;
    }
    const point = target.ref
      ? await this.refCenter(page, target.ref)
      : target.x !== undefined && target.y !== undefined
        ? { x: target.x, y: target.y }
        : null;
    if (!point) throw new Error("click needs selector, ref, or x and y");
    await page.mouse.click(point.x, point.y, options);
    return `clicked at (${Math.round(point.x)}, ${Math.round(point.y)})`;
  }

  /**
   * Types text. With a selector or ref the element is focused first (and cleared when `clear`).
   * Optionally presses a key afterwards, such as `Enter`.
   */
  async type(args: { text: string; selector?: string; ref?: string; clear?: boolean; submitKey?: string; tabId?: number }): Promise<string> {
    const { state } = await this.tab(args.tabId);
    const { page } = state;
    if (args.selector || args.ref) {
      if (args.selector) await page.click(args.selector);
      else {
        const point = await this.refCenter(page, args.ref!);
        await page.mouse.click(point.x, point.y);
      }
      if (args.clear) {
        await page.evaluate(() => {
          const el = document.activeElement as HTMLInputElement | null;
          if (el && "value" in el) {
            el.value = "";
            el.dispatchEvent(new Event("input", { bubbles: true }));
          }
        });
      }
    }
    await page.keyboard.type(args.text);
    if (args.submitKey) await page.keyboard.press(args.submitKey as KeyInput);
    return `typed ${args.text.length} chars${args.submitKey ? ` + ${args.submitKey}` : ""}`;
  }

  /** Presses a key or chord such as `Enter`, `Tab`, `Control+a`. */
  async press(keys: string, tabId?: number): Promise<void> {
    const { state } = await this.tab(tabId);
    const parts = keys.split("+") as KeyInput[];
    const key = parts.pop()!;
    for (const modifier of parts) await state.page.keyboard.down(modifier);
    await state.page.keyboard.press(key);
    for (const modifier of parts.reverse()) await state.page.keyboard.up(modifier);
  }

  /** Scrolls with a mouse wheel at the viewport centre, or scrolls a ref'd element into view. */
  async scroll(args: { deltaX?: number; deltaY?: number; ref?: string; tabId?: number }): Promise<{ scrollX: number; scrollY: number }> {
    const { state } = await this.tab(args.tabId);
    const { page } = state;
    if (args.ref) await this.refCenter(page, args.ref);
    else {
      const viewport = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
      await page.mouse.move(viewport.w / 2, viewport.h / 2);
      await page.mouse.wheel({ deltaX: args.deltaX ?? 0, deltaY: args.deltaY ?? 0 });
    }
    return page.evaluate(() => ({ scrollX, scrollY }));
  }

  /** Evaluates a JavaScript expression (awaiting promises) and returns its JSON value. */
  async evaluate(expression: string, tabId?: number): Promise<unknown> {
    const { state } = await this.tab(tabId);
    return state.page.evaluate(expression);
  }

  /** Sets the viewport size (each side clamped to 1..{@link MAX_SCREENSHOT_SIDE}). */
  async setViewport(width: number, height: number, tabId?: number): Promise<{ width: number; height: number }> {
    const { state } = await this.tab(tabId);
    const clamp = (n: number): number => Math.max(1, Math.min(MAX_SCREENSHOT_SIDE, Math.round(n)));
    const size = { width: clamp(width), height: clamp(height) };
    await state.page.setViewport(size);
    return size;
  }

  /** Returns and optionally clears the tab's buffered console messages and page errors. */
  async consoleMessages(tabId?: number, clear = false): Promise<ConsoleEntry[]> {
    const { state } = await this.tab(tabId);
    const messages = [...state.console];
    if (clear) state.console.length = 0;
    return messages;
  }

  /**
   * Saves a screenshot. Each side stays under 2000 px (the viewport is clamped and full-page
   * captures are cut at {@link MAX_SCREENSHOT_SIDE}); a PNG over 4 MB is recaptured as JPEG.
   *
   * @param path output file; relative paths resolve against `~/.local/share/kitesurf/screenshots`
   */
  async screenshot(args: { path?: string; fullPage?: boolean; format?: "png" | "jpeg"; quality?: number; tabId?: number }): Promise<ScreenshotResult> {
    const { id, state } = await this.tab(args.tabId);
    const { page } = state;
    const dims = await page.evaluate(() => ({
      viewportWidth: innerWidth,
      viewportHeight: innerHeight,
      docWidth: document.documentElement.scrollWidth,
      docHeight: document.documentElement.scrollHeight,
    }));
    if (dims.viewportWidth > MAX_SCREENSHOT_SIDE || dims.viewportHeight > MAX_SCREENSHOT_SIDE) {
      await this.setViewport(dims.viewportWidth, dims.viewportHeight, id);
      dims.viewportWidth = Math.min(dims.viewportWidth, MAX_SCREENSHOT_SIDE);
      dims.viewportHeight = Math.min(dims.viewportHeight, MAX_SCREENSHOT_SIDE);
    }
    const width = Math.min(dims.viewportWidth, MAX_SCREENSHOT_SIDE);
    const fullHeight = args.fullPage ? Math.max(dims.docHeight, dims.viewportHeight) : dims.viewportHeight;
    const height = Math.min(fullHeight, MAX_SCREENSHOT_SIDE);
    const truncated = Boolean(args.fullPage) && fullHeight > MAX_SCREENSHOT_SIDE;
    const clip = args.fullPage ? { x: 0, y: 0, width, height } : undefined;

    const capture = async (format: "png" | "jpeg", quality?: number): Promise<Buffer> =>
      Buffer.from(
        await page.screenshot({
          type: format,
          ...(format === "jpeg" ? { quality: quality ?? 80 } : {}),
          ...(clip ? { clip, captureBeyondViewport: true } : {}),
        }),
      );

    let format = args.format ?? "png";
    let data = await capture(format, args.quality);
    if (data.length > MAX_SCREENSHOT_BYTES) {
      format = "jpeg";
      for (const quality of [80, 60, 40]) {
        data = await capture("jpeg", quality);
        if (data.length <= MAX_SCREENSHOT_BYTES) break;
      }
    }
    const size = format === "png" ? pngSize(data) : { width, height };
    if (size.width > MAX_SCREENSHOT_SIDE || size.height > MAX_SCREENSHOT_SIDE) {
      throw new Error(`engine returned ${size.width}x${size.height}, over the ${MAX_SCREENSHOT_SIDE} px limit`);
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const requested = args.path ?? `kitesurf-${stamp}.${format === "png" ? "png" : "jpg"}`;
    const path = isAbsolute(requested) ? requested : resolve(join(kitesurfHome(), "screenshots"), requested);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
    return { path, format, width: size.width, height: size.height, bytes: data.length, truncated, data };
  }
}
