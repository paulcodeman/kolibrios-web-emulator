const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { test, expect } = require("playwright/test");

test.use({viewport:{width:393,height:873},deviceScaleFactor:2.75,isMobile:true,hasTouch:true});

test("system keyboard button routes committed text and editing keys to CEdit", async ({page,context}) => {
  await page.goto(pathToFileURL(path.resolve(__dirname, "../launcher.html")).href);
  await page.waitForFunction(() => window.__app?.sessionManager?.processes.some(
    p => /\/@TASKBAR$/i.test(p.displayPath) && p.displayReady));
  const file = "/tmp0/1/mobile-keyboard.txt";
  const pid = await page.evaluate(async file => {
    const app = window.__app;
    const created = app.browserFsRoot.mutationProvider(
      "create-file", file, {data:new TextEncoder().encode("TAIL\r\n")});
    if (created.errorCode !== 0) throw new Error("Cannot write fixture");
    const editor = await app.sessionManager.launchPathAsync(
      "/sys/DEVELOP/CEDIT", {activate:true,processArgs:file});
    return editor.pid;
  }, file);
  await page.waitForFunction(pid=>{
    const p = window.__app.sessionManager.processByPid.get(pid);
    return p?.displayReady && p.emulator.windowTitle.includes("mobile-keyboard.txt") &&
      p.emulator.buttons.length > 20;
  }, pid);
  const keyboard = page.getByRole("button",{name:"Show system keyboard"});
  const field = page.getByRole("textbox",{name:"Type in the active KolibriOS window"});
  await expect(keyboard).toBeEnabled();
  const box = await keyboard.boundingBox();
  expect(box.x+box.width).toBeLessThan(393);
  await keyboard.tap();
  await expect(field).toBeFocused();
  await expect(keyboard).toHaveAttribute("aria-pressed","true");

  await page.keyboard.insertText("abx");
  await page.keyboard.press("Backspace");
  // Exercise an IME commit, not a series of hardware keydown events.
  const cdp = await context.newCDPSession(page);
  await cdp.send("Input.imeSetComposition",{text:"И",selectionStart:1,selectionEnd:1});
  await cdp.send("Input.insertText",{text:"Я"});
  await expect(field).toHaveValue("\u200b");
  await page.keyboard.press("Enter");
  await page.waitForFunction(pid => window.__app.sessionManager.processByPid.get(pid).emulator.keyBuffer.length === 0, pid);
  await page.keyboard.insertText("z");
  await page.waitForFunction(pid => window.__app.sessionManager.processByPid.get(pid).emulator.keyBuffer.length === 0, pid);
  await expect(field).toBeFocused();

  await keyboard.tap();
  await expect(keyboard).toHaveAttribute("aria-pressed","false");
  await expect(field).not.toBeFocused();
  const save = await page.evaluate(pid => {
    const r=window.__app.sessionManager.processByPid.get(pid).shellEl.getBoundingClientRect();
    return {x:r.x+84, y:r.y+62};
  },pid);
  await page.touchscreen.tap(save.x,save.y);
  await expect.poll(async () => page.evaluate(file => {
    const bytes=window.__app.browserFsRoot.fileProvider(file);
    return new TextDecoder("ibm866").decode(bytes);
  }, file)).toBe("abЯ\r\nzTAIL\r\n");
});

test("keyboard opens once when a saved program launches after a user gesture", async ({page}) => {
  await page.addInitScript(() => {
    window.keyboardRequests = [];
    Object.defineProperty(navigator,"virtualKeyboard",{configurable:true,value:{
      boundingRect:{height:0},
      show:() => window.keyboardRequests.push("show"),
      hide:() => window.keyboardRequests.push("hide")
    }});
  });
  const url=pathToFileURL(path.resolve(__dirname, "../launcher.html")).href;
  const launch = async (reopen) => {
    if (reopen) await page.goto(url);
    await page.waitForFunction(() => window.__app?.sessionManager?.processes.some(
      p => /\/@TASKBAR$/i.test(p.displayPath) && p.displayReady));
    return page.evaluate(async ()=>(await window.__app.sessionManager.launchPathAsync(
      "/sys/DEVELOP/CEDIT",{activate:true})).pid);
  };
  await launch(true);
  await page.getByRole("button",{name:"Program settings"}).tap();
  const settings=page.getByRole("dialog");
  await settings.getByLabel("Open system keyboard on launch").check();
  await settings.getByRole("button",{name:"Save"}).tap();

  await page.goto(url);
  // A real tap gives the page user activation on this new navigation.
  await page.touchscreen.tap(275,230);
  const next=await launch(false);
  await page.waitForFunction(pid=>window.__app.sessionManager.processByPid.get(pid)?.displayReady,next);
  const field=page.getByRole("textbox",{name:"Type in the active KolibriOS window"});
  await expect(field).toBeFocused();
  expect(await page.evaluate(()=>window.keyboardRequests)).toEqual(["show"]);
  const toggle = page.getByRole("button",{name:"Show system keyboard"});
  await toggle.tap(); // Height is zero: manually retry the ignored automatic request.
  expect(await page.evaluate(()=>window.keyboardRequests)).toEqual(["show","show"]);
  await page.evaluate(()=>{navigator.virtualKeyboard.boundingRect.height=240;});
  await toggle.tap();
  await page.evaluate(()=>{window.__app.sessionManager.onProcessVisualStateChanged();});
  await expect(field).not.toBeFocused();
  expect(await page.evaluate(()=>window.keyboardRequests)).toEqual(["show","show","hide"]);
});

for (const close of ["window button", "guest exit"]) {
  test(`system keyboard hides before losing input focus on ${close}`, async ({page}) => {
    await page.addInitScript(() => {
      window.keyboardRequests = [];
      Object.defineProperty(navigator,"virtualKeyboard",{configurable:true,value:{
        show:() => window.keyboardRequests.push(["show",true]),
        hide:() => window.keyboardRequests.push(["hide",
          document.activeElement?.classList.contains("workspace-mobile-keyboard-input")])
      }});
    });
    await page.goto(pathToFileURL(path.resolve(__dirname, "../launcher.html")).href);
    await page.waitForFunction(() => window.__app?.sessionManager?.processes.some(
      p => /\/@TASKBAR$/i.test(p.displayPath) && p.displayReady));
    const pid = await page.evaluate(async ()=>(await window.__app.sessionManager.launchPathAsync(
      "/sys/DEVELOP/CEDIT",{activate:true})).pid);
    await page.waitForFunction(pid=>{
      const p=window.__app.sessionManager.processByPid.get(pid);
      return p?.displayReady && p.emulator.buttons.length > 20;
    },pid);
    await page.getByRole("button",{name:"Show system keyboard"}).tap();
    const field=page.getByRole("textbox",{name:"Type in the active KolibriOS window"});
    await expect(field).toBeFocused();
    if (close === "guest exit") {
      await page.evaluate(pid=>{window.__app.sessionManager.processByPid.get(pid).stop("terminated");},pid);
    } else {
      const closePoint=await page.evaluate(pid=>{
        const p=window.__app.sessionManager.processByPid.get(pid);
        const r=p.shellEl.getBoundingClientRect();
        // Locate the actual guest window chrome button within the viewport.
        for (let y=6;y<19;y++) for (let x=p.windowWidth-12;x>=p.windowWidth-38;x--) {
          if (r.left+x < innerWidth && p.hitTestChrome(x,y)==="close") {
            return {x:r.left+x,y:r.top+y};
          }
        }
        throw new Error("Cannot locate window close button");
      },pid);
      await page.touchscreen.tap(closePoint.x,closePoint.y);
    }
    await page.waitForFunction(pid=>!window.__app.sessionManager.processByPid.has(pid),pid);
    await expect(field).not.toBeFocused();
    expect(await page.evaluate(()=>window.keyboardRequests)).toEqual([["show",true],["hide",true]]);
  });
}

for (const leave of ["settings", "outside tap", "window blur", "Tab key", "program switch"]) {
  test(`system keyboard hides while focused on ${leave}`, async ({page}) => {
    await page.addInitScript(() => {
      window.keyboardRequests = [];
      Object.defineProperty(navigator,"virtualKeyboard",{configurable:true,value:{
        show:() => window.keyboardRequests.push(["show",true]),
        hide:() => window.keyboardRequests.push(["hide",
          document.activeElement?.classList.contains("workspace-mobile-keyboard-input")])
      }});
    });
    await page.goto(pathToFileURL(path.resolve(__dirname, "../launcher.html")).href);
    await page.waitForFunction(() => window.__app?.sessionManager?.processes.some(
      p => /\/@TASKBAR$/i.test(p.displayPath) && p.displayReady));
    const pid = await page.evaluate(async ()=>(await window.__app.sessionManager.launchPathAsync(
      "/sys/DEVELOP/CEDIT",{activate:true})).pid);
    await page.waitForFunction(pid=>{
      const p=window.__app.sessionManager.processByPid.get(pid);
      return p?.displayReady && p.emulator.buttons.length > 20;
    },pid);
    await page.getByRole("button",{name:"Show system keyboard"}).tap();
    const field=page.getByRole("textbox",{name:"Type in the active KolibriOS window"});
    await expect(field).toBeFocused();
    if (leave === "settings") {
      await page.getByRole("button",{name:"Program settings"}).tap();
      await expect(page.getByRole("dialog")).toBeVisible();
    } else if (leave === "outside tap") {
      // The toolbar brand is cancellable here so we can inspect the old page.
      await page.locator(".navbar-brand").evaluate(el=>el.addEventListener("click",event=>event.preventDefault()));
      await page.locator(".navbar-brand").tap();
    } else if (leave === "Tab key") {
      await page.keyboard.press("Tab");
    } else if (leave === "program switch") {
      await page.evaluate(async () => {
        await window.__app.sessionManager.launchPathAsync("/sys/mousecfg",{activate:true});
      });
      expect(await page.evaluate(()=>window.__app.sessionManager.getActiveProcess()?.processPath.toLowerCase()))
        .toBe("/sys/mousecfg");
    } else {
      await page.evaluate(()=>window.dispatchEvent(new Event("blur")));
    }
    await expect(field).not.toBeFocused();
    expect(await page.evaluate(()=>window.keyboardRequests)).toEqual([["show",true],["hide",true]]);
    expect(await page.evaluate(pid=>window.__app.sessionManager.processByPid.has(pid),pid)).toBe(true);
  });
}

for (const leave of ["outside tap", "window blur", "none", "incomplete", "guest switch"]) {
  test(`CEdit saves IME text correctly after ${leave}`, async ({page}) => {
    await page.goto(pathToFileURL(path.resolve(__dirname, "../launcher.html")).href);
    await page.waitForFunction(() => window.__app?.sessionManager?.processes.some(
      p => /\/@TASKBAR$/i.test(p.displayPath) && p.displayReady));
    const files = ["/tmp0/1/ime-target.txt", "/tmp0/1/ime-other.txt"];
    const pids = await page.evaluate(async ({files, leave}) => {
      const app = window.__app;
      const pids = [];
      for (const file of files.slice(0, leave === "guest switch" ? 2 : 1)) {
        const created = app.browserFsRoot.mutationProvider(
          "create-file", file, {data:new TextEncoder().encode("TAIL\r\n")});
        if (created.errorCode !== 0) throw new Error("Cannot write fixture");
        const editor = await app.sessionManager.launchPathAsync(
          "/sys/DEVELOP/CEDIT", {activate:true,processArgs:file});
        pids.push(editor.pid);
      }
      return pids;
    }, {files, leave});
    await page.waitForFunction(pids => pids.every(pid => {
      const p = window.__app.sessionManager.processByPid.get(pid);
      return p?.displayReady && p.emulator.buttons.length > 20;
    }), pids);
    await page.evaluate(pid => {
      const m = window.__app.sessionManager;
      m.setActiveProcess(m.processByPid.get(pid));
    }, pids[0]);
    const field = page.getByRole("textbox",{name:"Type in the active KolibriOS window"});
    await page.getByRole("button",{name:"Show system keyboard"}).tap();
    await expect(field).toBeFocused();
    // Mark the buffer as modified before the transition. A dropped commit
    // must not look like a passing test simply because Save had nothing to do.
    await page.keyboard.insertText("z");
    const waitForGuestKeys = pid => page.waitForFunction(pid =>
      window.__app.sessionManager.processByPid.get(pid).emulator.keyBuffer.length === 0, pid);
    await waitForGuestKeys(pids[0]);
    await field.evaluate((input, {leave, other}) => {
      const text = "\u042f";
      input.dispatchEvent(new CompositionEvent("compositionstart", {bubbles:true}));
      input.value = "\u200b" + text;
      if (leave !== "incomplete") {
        input.dispatchEvent(new CompositionEvent("compositionend", {bubbles:true,data:text}));
        input.dispatchEvent(new InputEvent("input", {bubbles:true,data:text,inputType:"insertText"}));
      }
      // Force focus changes before the deferred commit is allowed to run.
      if (leave === "window blur") window.dispatchEvent(new Event("blur"));
      else if (leave === "guest switch") {
        const m = window.__app.sessionManager;
        m.setActiveProcess(m.processByPid.get(other));
      } else if (leave !== "none") {
        document.querySelector(".navbar-brand").dispatchEvent(
          new PointerEvent("pointerdown", {bubbles:true,pointerType:"touch"}));
      }
    }, {leave, other:pids[1]});
    if (leave === "none") {
      await expect(field).toHaveValue("\u200b");
      await page.getByRole("button",{name:"Show system keyboard"}).tap();
    }
    await expect(field).not.toBeFocused();
    for (const [index, pid] of pids.entries()) {
      if (index !== 0) {
        await page.evaluate(pid => {
          const m = window.__app.sessionManager;
          m.setActiveProcess(m.processByPid.get(pid));
        }, pid);
        await page.getByRole("button",{name:"Show system keyboard"}).tap();
        await expect(field).toBeFocused();
        await page.keyboard.insertText("z");
        await waitForGuestKeys(pid);
        await page.getByRole("button",{name:"Show system keyboard"}).tap();
      }
      await waitForGuestKeys(pid);
      const save = await page.evaluate(pid => {
        const m = window.__app.sessionManager;
        const p = m.processByPid.get(pid);
        m.setActiveProcess(p);
        p.focusShell();
        const r = p.shellEl.getBoundingClientRect();
        return {x:r.x+84, y:r.y+62};
      }, pid);
      await page.touchscreen.tap(save.x,save.y);
      const commitsToTarget = index === 0 && !["incomplete", "guest switch"].includes(leave);
      await expect.poll(() => page.evaluate(file => {
        const bytes = window.__app.browserFsRoot.fileProvider(file);
        return new TextDecoder("ibm866").decode(bytes);
      }, files[index])).toBe("z"+(commitsToTarget ? "\u042f" : "")+"TAIL\r\n");
    }
  });
}
