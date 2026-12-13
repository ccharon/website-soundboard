#!/usr/bin/env node
// Browser test for the soundboard, without dependencies: Node >= 22 and Chromium.
//   node tests/e2e.mjs            (CHROMIUM=/path/to/chrome to override, CI=1 adds --no-sandbox,
//                                  SCREENSHOTS=dir saves the layout at several widths)
// Serves the repository root on a random port, drives headless Chromium through the
// DevTools protocol and checks markup, media files and playback behaviour.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFile, readdir, mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, normalize, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
    ".mp3": "audio/mpeg", ".jpg": "image/jpeg" };

const failOnce = new Set(); // request paths answered once with 404, to test retries

const server = createServer(async (req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname));
    if (failOnce.delete(path)) { res.writeHead(404).end(); return; }
    const file = join(root, path === "/" ? "index.html" : path);
    if (!file.startsWith(root)) { res.writeHead(403).end(); return; }
    try {
        const body = await readFile(file);
        res.writeHead(200, { "Content-Type": types[extname(file)] ?? "application/octet-stream" }).end(body);
    } catch {
        res.writeHead(404).end();
    }
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const base = `http://127.0.0.1:${server.address().port}/`;

const profile = await mkdtemp(join(tmpdir(), "soundboard-e2e-"));
const args = ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
    "--autoplay-policy=no-user-gesture-required", "--mute-audio", "--no-first-run", "about:blank"];
if (process.env.CI) args.unshift("--no-sandbox");
// detached: own process group, so cleanup can also stop Chrome's helper processes.
const chrome = spawn(process.env.CHROMIUM ?? "chromium", args, { stdio: ["ignore", "ignore", "pipe"], detached: true });
let browserWsUrl = null; // DevTools endpoint of the browser, for a clean shutdown

let failures = 0;
setTimeout(() => {
    console.error("FAIL timeout: test did not finish within 90 s");
    cleanup().finally(() => process.exit(1));
}, 90000).unref();
// Ctrl-C does not reach Chrome in its own process group: stop it here.
process.once("SIGINT", () => cleanup().finally(() => process.exit(130)));
function check(ok, what) {
    console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
    if (!ok) failures++;
    return ok;
}

const sleepMs = (ms) => new Promise((ok) => setTimeout(ok, ms));

// Shuts Chrome down and removes its profile, in at most about 20 s. Never fails the
// test: by the time it runs, all checks have been reported. (With the google-chrome
// wrapper, helper processes may still write to the profile after the main process
// has exited.)
let cleaning = null;
function cleanup() {
    cleaning ??= shutdown();
    return cleaning;
}

async function shutdown() {
    const running = () => chrome.exitCode === null && chrome.signalCode === null;
    const exited = new Promise((ok) => (running() ? chrome.once("exit", ok) : ok()));
    if (running() && browserWsUrl) {
        // Browser.close lets Chrome end all its processes itself.
        try {
            const ws = new WebSocket(browserWsUrl);
            await Promise.race([
                new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail; ws.onclose = fail; }),
                sleepMs(2000).then(() => { throw new Error("no answer"); }),
            ]);
            ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
        } catch { /* fall through to the signals below */ }
        await Promise.race([exited, sleepMs(5000)]);
    }
    for (const signal of ["SIGTERM", "SIGKILL"]) {
        try { process.kill(-chrome.pid, signal); } catch { /* group already gone */ }
        if (signal === "SIGTERM") await Promise.race([exited, sleepMs(3000)]);
    }
    server.close();
    // rm starts over on every retry and only ends once nothing writes any more,
    // so it gets a time limit of its own; a leftover profile in /tmp is harmless.
    const removed = rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
        .then(() => null, (err) => err.message);
    const problem = await Promise.race([removed, sleepMs(10000).then(() => "still in use after 10 s")]);
    if (problem) console.warn(`warning: could not remove ${profile}: ${problem}`);
}

try {
    const wsUrl = await new Promise((ok, fail) => {
        const timer = setTimeout(() => fail(new Error("timeout: chrome start (CI=1 for --no-sandbox?)")), 15000);
        let log = "";
        chrome.stderr.on("data", (d) => {
            log += d;
            const m = log.match(/DevTools listening on (ws:\/\/\S+)/);
            if (m) { clearTimeout(timer); browserWsUrl = m[1]; ok(m[1]); }
        });
        chrome.on("exit", () => fail(new Error(`chrome exited:\n${log}`)));
        chrome.on("error", (err) => fail(new Error(`cannot start ${process.env.CHROMIUM ?? "chromium"}: ${err.message}`)));
    });
    const targets = await (await fetch(wsUrl.replace("ws://", "http://").replace(/\/devtools\/.*/, "/json"))).json();
    const page = targets.find((t) => t.type === "page");
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((ok) => ws.addEventListener("open", ok, { once: true }));

    let id = 0;
    const pending = new Map();
    const errors = [];
    ws.addEventListener("message", ({ data }) => {
        const msg = JSON.parse(data);
        if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
        if (msg.method === "Runtime.exceptionThrown") errors.push(msg.params.exceptionDetails.text);
        if (msg.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(msg.params.type))
            errors.push(msg.params.args.map((a) => a.value ?? a.description).join(" "));
    });
    // A closed connection (Chrome crashed) fails every pending and later call.
    let closed = null;
    ws.addEventListener("close", () => {
        closed = new Error("DevTools connection closed");
        for (const reply of pending.values()) reply({ error: { message: closed.message } });
        pending.clear();
    });
    const send = (method, params = {}) => new Promise((ok, fail) => {
        if (closed) { fail(closed); return; }
        const n = ++id;
        pending.set(n, (msg) => (msg.error ? fail(new Error(`${method}: ${msg.error.message}`)) : ok(msg.result)));
        ws.send(JSON.stringify({ id: n, method, params }));
    });
    const evaluate = async (expression) => {
        const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        if (r.exceptionDetails) throw new Error(`${expression}: ${r.exceptionDetails.exception?.description}`);
        return r.result.value;
    };
    const sleep = sleepMs;
    // Polls an expression until it is truthy; returns its last value.
    const waitFor = async (expression, ms = 5000) => {
        const end = Date.now() + ms;
        let v;
        while (!(v = await evaluate(expression)) && Date.now() < end) await sleep(50);
        return v;
    };

    await send("Runtime.enable");
    await send("Page.enable");
    await send("Network.enable");
    await send("Network.setCacheDisabled", { cacheDisabled: true });
    await send("Page.navigate", { url: base });
    await waitFor("document.readyState === 'complete'");

    // Markup: every button has a sound, sounds are unique, all files exist.
    const buttons = await evaluate(`[...document.querySelectorAll(".grid-container button")]
        .map((b) => ({ text: b.textContent.trim(), sound: b.dataset.sound ?? null,
            label: b.getAttribute("aria-label"), pressed: b.getAttribute("aria-pressed") }))`);
    check(buttons.length > 0, `${buttons.length} buttons found`);
    const silent = buttons.filter((b) => !b.sound).map((b) => b.text);
    check(silent.length === 0, `every button has data-sound${silent.length ? ` (missing: ${silent.join(" ")})` : ""}`);
    const unlabelled = buttons.filter((b) => !b.label?.trim()).map((b) => b.text);
    check(unlabelled.length === 0, `every button has an aria-label${unlabelled.length ? ` (missing: ${unlabelled.join(" ")})` : ""}`);
    check(buttons.filter((b) => b.sound).every((b) => b.pressed === "false"), "sound buttons start with aria-pressed=false");
    check(await evaluate("document.querySelectorAll('main, h1').length") === 2, "page has a main landmark and a heading");
    // Every sound button has a comment with its Pixabay source page right above it.
    const unsourced = await evaluate(`[...document.querySelectorAll("button[data-sound]")].filter((b) => {
        let n = b.previousSibling;
        while (n && n.nodeType === Node.TEXT_NODE && !n.textContent.trim()) n = n.previousSibling;
        return !(n && n.nodeType === Node.COMMENT_NODE && /https:\\/\\/pixabay\\.com\\//.test(n.textContent));
    }).map((b) => b.textContent.trim())`);
    check(unsourced.length === 0, `every sound has a source comment${unsourced.length ? ` (missing: ${unsourced.join(" ")})` : ""}`);
    const names = buttons.map((b) => b.sound).filter(Boolean);
    check(new Set(names).size === names.length, "data-sound values are unique");
    const media = (await readdir(join(root, "media"))).filter((f) => f.endsWith(".mp3")).map((f) => f.slice(0, -4));
    const missing = names.filter((n) => !media.includes(n));
    check(missing.length === 0, `every data-sound has a media file${missing.length ? ` (missing: ${missing.join(", ")})` : ""}`);
    const unused = media.filter((m) => !names.includes(m));
    check(unused.length === 0, `every media file is used${unused.length ? ` (unused: ${unused.join(", ")})` : ""}`);

    // Every file decodes in the browser.
    const broken = await evaluate(`Promise.all(${JSON.stringify(names)}.map((n) => new Promise((ok) => {
        const a = new Audio("media/" + n + ".mp3");
        a.onloadedmetadata = () => ok(null);
        a.onerror = () => ok(n);
        setTimeout(() => ok(n + " (timeout)"), 10000);
    }))).then((r) => r.filter(Boolean))`);
    check(broken.length === 0, `all sounds load${broken.length ? ` (broken: ${broken.join(", ")})` : ""}`);

    // Playback: one sound at a time, toggling, ended resets the state.
    const playable = buttons.filter((b) => b.sound);
    const [a, b] = playable.map((x) => x.sound);
    const click = (n) => evaluate(`document.querySelector('[data-sound="${n}"]').click()`);
    const playingName = () => evaluate("current ? current.button.dataset.sound : null");
    const isPaused = (n) => evaluate(`sounds.get("${n}").paused`);
    const pressedExpr = (n) => `document.querySelector('[data-sound="${n}"]').getAttribute("aria-pressed")`;
    const pressed = (n) => evaluate(pressedExpr(n));
    // aria-pressed follows media events, which are queued tasks: wait for the value.
    const becomes = (n, v) => waitFor(`${pressedExpr(n)} === "${v}"`);

    await click(a);
    check(await waitFor(`!sounds.get("${a}").paused`), `click ${a}: plays`);
    check(await playingName() === a, `click ${a}: is the current sound`);
    check(await becomes(a, "true"), `click ${a}: aria-pressed=true`);
    await click(b);
    check(await waitFor(`!sounds.get("${b}").paused`), `click ${b}: plays`);
    check(await isPaused(a), `click ${b}: ${a} stopped`);
    check(await evaluate(`sounds.get("${a}").currentTime`) === 0, `click ${b}: ${a} rewound`);
    check(await becomes(a, "false") && await becomes(b, "true"), `click ${b}: aria-pressed moved from ${a} to ${b}`);
    await click(b);
    check(await isPaused(b), `click ${b} again: stopped`);
    check(await playingName() === null, `click ${b} again: nothing current`);
    check(await becomes(b, "false"), `click ${b} again: aria-pressed=false`);
    await click(b);
    check(await waitFor(`!sounds.get("${b}").paused`), `click ${b} a third time: plays again`);
    // Chromium reports duration Infinity for these MP3s until the file is fully loaded.
    if (check(await waitFor(`isFinite(sounds.get("${b}").duration)`), `${b}: duration known`)) {
        await evaluate(`(() => { const s = sounds.get("${b}"); s.currentTime = s.duration - 0.05; })()`);
        check(await waitFor("current === null"), `${b} ended: nothing current`);
        check(await becomes(b, "false"), `${b} ended: aria-pressed=false`);
    }
    await click(b);
    check(await waitFor(`!sounds.get("${b}").paused`), `click ${b} after end: plays`);
    check(await evaluate(`sounds.get("${b}").currentTime`) < 1, `click ${b} after end: from the start`);
    await click(b);

    // Fast clicks must not leave two sounds playing.
    await evaluate(`(() => { for (const n of ${JSON.stringify(names.slice(0, 6))})
        document.querySelector('[data-sound="' + n + '"]').click(); })()`);
    await sleep(500);
    const running = await evaluate("[...sounds.entries()].filter(([, s]) => !s.paused).map(([n]) => n)");
    const last = names[Math.min(names.length, 6) - 1];
    check(running.length === 1 && running[0] === last,
        `rapid clicks: only the last one (${last}) plays (${running.join(", ") || "none"})`);
    check(await playingName() === last, `rapid clicks: ${last} is the current sound`);
    const pressedNow = await evaluate(`[...document.querySelectorAll('[aria-pressed="true"]')].map((b) => b.dataset.sound)`);
    check(pressedNow.length === 1 && pressedNow[0] === last, `rapid clicks: only ${last} has aria-pressed=true (${pressedNow.join(", ")})`);
    await click(last);

    // A sound paused from outside (lock screen, headset) plays again on the first click.
    await click(a);
    await waitFor(`sounds.get("${a}").currentTime > 0.2`);
    await evaluate(`sounds.get("${a}").pause()`);
    check(await becomes(a, "false"), `${a} paused externally: aria-pressed=false`);
    await click(a);
    check(await waitFor(`!sounds.get("${a}").paused`), `${a} paused externally: one click plays it again`);
    await click(a);

    // A failed load does not leave the button dead: the next click retries.
    const c = names[names.length - 1];
    failOnce.add(`/media/${c}.mp3`);
    await evaluate("sounds.clear()");
    errors.length = 0;
    await click(c);
    check(await waitFor(`!sounds.has("${c}")`), `${c} with 404: failed sound is dropped`);
    check(errors.some((e) => e.includes("Cannot play")), `${c} with 404: warning logged`);
    check(await becomes(c, "false"), `${c} with 404: aria-pressed=false`);
    errors.length = 0;
    await click(c);
    check(await waitFor(`sounds.has("${c}") && !sounds.get("${c}").paused`), `${c} after 404: next click plays`);
    // An error event on its own (WebKit fires it after the play() rejection, a stream can
    // also fail mid-playback) must reset the state as well.
    await evaluate(`(() => { const el = sounds.get("${c}"); el.dispatchEvent(new Event("error")); el.pause(); })()`);
    check(await pressed(c) === "false" && await playingName() === null && !(await evaluate(`sounds.has("${c}")`)),
        `${c} error event while playing: aria-pressed=false, nothing current, element dropped`);

    // Layout: no horizontal scrolling, buttons big enough to tap, at phone to desktop widths.
    for (const [width, height] of [[320, 640], [360, 780], [768, 1024], [1280, 800], [1920, 1080], [3840, 2160]]) {
        await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 800 });
        await sleep(100);
        const m = await evaluate(`(() => {
            const r = [...document.querySelectorAll(".emoji-button")].map((b) => b.getBoundingClientRect());
            const rows = new Set(r.map((x) => Math.round(x.top))).size;
            return { scroll: document.documentElement.scrollWidth, inner: document.documentElement.clientWidth,
                size: Math.round(r[0].width), cols: Math.round(r.length / rows),
                overlap: r.some((a, i) => r.some((b, j) => i < j && a.left < b.right && b.left < a.right
                    && a.top < b.bottom && b.top < a.bottom)) };
        })()`);
        check(m.scroll <= m.inner && !m.overlap && m.size >= 48,
            `${width}px wide: ${m.cols} columns of ${m.size}px, no horizontal scroll, no overlap`);
        if (process.env.SCREENSHOTS) {
            await mkdir(process.env.SCREENSHOTS, { recursive: true });
            const { data } = await send("Page.captureScreenshot", { format: "png" });
            await writeFile(join(process.env.SCREENSHOTS, `${width}.png`), Buffer.from(data, "base64"));
        }
    }

    // Keyboard focus shows a dashed ring; in high contrast mode playing shows a border.
    await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await evaluate("document.activeElement.blur()");
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
    const focus = await evaluate(`(() => { const b = document.activeElement;
        return { visible: b.matches(":focus-visible"), style: getComputedStyle(b).outlineStyle }; })()`);
    check(focus.visible && focus.style === "dashed", `Tab: first button has a dashed focus ring (${focus.style})`);
    await send("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" },
        { name: "prefers-reduced-motion", value: "reduce" }] });
    const forced = await evaluate(`(() => { const b = document.querySelector("[data-sound]");
        const off = getComputedStyle(b).borderTopStyle;
        b.setAttribute("aria-pressed", "true");
        const on = getComputedStyle(b).borderTopStyle;
        b.setAttribute("aria-pressed", "false");
        return off + " -> " + on; })()`);
    check(forced === "none -> solid", `forced colors: playing button gets a solid border (${forced})`);
    await send("Emulation.setEmulatedMedia", { features: [] });

    check(errors.length === 0, `no console errors${errors.length ? `: ${errors.join(" | ")}` : ""}`);
    ws.close();
} catch (err) {
    console.error(err);
    failures++;
} finally {
    await cleanup();
}
console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
