import { test, expect } from "../fixtures/electron";
import { writeFileSync } from "fs";
import path from "path";

const TRANSFER_ENV = {
  STENOAI_E2E_MEETING_TRANSFER: "1",
  STENOAI_E2E_RENDERER_PLATFORM: "darwin",
  STENOAI_E2E_MOCK_PARAKEET_INSTALLED: "1",
};

const mockCalls = (app: import("@playwright/test").ElectronApplication) =>
  app.evaluate(
    () => (global as unknown as { __mockIpcCalls: string[] }).__mockIpcCalls,
  );

test("Import Steno package opens the imported Swift note on My notes", async ({
  launchApp,
}) => {
  const { app, page } = await launchApp({ mockIpc: true, env: TRANSFER_ENV });

  await page.getByRole("button", { name: "Recording options" }).click();
  await page.getByRole("button", { name: "Import Steno package…" }).click();

  await expect(page).toHaveURL(/#\/meetings\/imported-swift-note_summary\.md/);
  await expect(page.getByTestId("tab-notes")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByTestId("my-notes-input")).toHaveValue(
    "Notes written on iPhone and transferred to this Mac.",
  );

  await expect.poll(() => mockCalls(app)).toContain("import-meeting-package");
});

test("dropping a .stenomeeting package imports it through the meeting-transfer path", async ({
  launchApp,
  userDataDir,
}) => {
  const packagePath = path.join(userDataDir, "dropped.stenomeeting");
  writeFileSync(packagePath, "synthetic T1 package bytes");
  const { app, page } = await launchApp({ mockIpc: true, env: TRANSFER_ENV });

  await page.evaluate(() => {
    const input = document.createElement("input");
    input.type = "file";
    input.id = "meeting-transfer-drop-fixture";
    document.getElementById(input.id)?.remove();
    document.body.appendChild(input);
  });
  await page.setInputFiles("#meeting-transfer-drop-fixture", packagePath);
  await page.evaluate(() => {
    const input = document.querySelector<HTMLInputElement>(
      "#meeting-transfer-drop-fixture",
    )!;
    const transfer = new DataTransfer();
    transfer.items.add(input.files![0]);
    window.dispatchEvent(
      new DragEvent("dragenter", {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
      }),
    );
    window.dispatchEvent(
      new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
      }),
    );
  });

  await expect(page).toHaveURL(/#\/meetings\/imported-swift-note_summary\.md/);
  await expect(page.getByTestId("my-notes-input")).toHaveValue(
    "Notes written on iPhone and transferred to this Mac.",
  );
  await expect.poll(() => mockCalls(app)).toContain("import-meeting-package");
});

for (const platform of ["win32", "linux"]) {
  test(`meeting-transfer actions are available on ${platform}`, async ({
    launchApp,
    userDataDir,
  }) => {
    const { app, page } = await launchApp({
      mockIpc: true,
      env: { ...TRANSFER_ENV, STENOAI_E2E_RENDERER_PLATFORM: platform },
    });

    await page.getByRole("button", { name: "Recording options" }).click();
    await page.getByRole("button", { name: "Import Steno package…" }).click();
    await expect(page).toHaveURL(/#\/meetings\/imported-swift-note_summary\.md/);
    await expect.poll(() => mockCalls(app)).toContain("import-meeting-package");

    await expect(page.getByTestId("meeting-detail")).toBeVisible();
    await page.getByRole("button", { name: "More options" }).click();
    await expect(
      page.getByRole("button", { name: "Share Steno package…" }),
    ).toBeEnabled();

    // Drag and drop takes the same route as on macOS.
    const packagePath = path.join(userDataDir, "dropped.stenomeeting");
    writeFileSync(packagePath, "synthetic T1 package bytes");
    await page.keyboard.press("Escape");
    await page.evaluate(() => {
      const input = document.createElement("input");
      input.type = "file";
      input.id = "meeting-transfer-drop-fixture";
      document.body.appendChild(input);
    });
    await page.setInputFiles("#meeting-transfer-drop-fixture", packagePath);
    const before = (await mockCalls(app)).filter(
      (call) => call === "import-meeting-package",
    ).length;
    await page.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>(
        "#meeting-transfer-drop-fixture",
      )!;
      const transfer = new DataTransfer();
      transfer.items.add(input.files![0]);
      window.dispatchEvent(
        new DragEvent("drop", {
          bubbles: true,
          cancelable: true,
          dataTransfer: transfer,
        }),
      );
    });
    await expect
      .poll(
        async () =>
          (await mockCalls(app)).filter(
            (call) => call === "import-meeting-package",
          ).length,
      )
      .toBe(before + 1);
  });
}

test("Share Steno package is disabled while the note is processing", async ({
  launchApp,
}) => {
  const { page } = await launchApp({
    mockIpc: true,
    env: {
      ...TRANSFER_ENV,
      STENOAI_E2E_MEETING_TRANSFER: "0",
      STENOAI_E2E_SEED_PROCESSING_NOTE: "1",
    },
  });

  await page.evaluate(() => {
    window.location.hash = "#/meetings/processing_summary.md";
  });
  await expect(page.getByTestId("meeting-detail")).toBeVisible();
  await page.getByRole("button", { name: "More options" }).click();
  await expect(
    page.getByRole("button", { name: "Share Steno package…" }),
  ).toBeDisabled();
});

test("package actions are disabled while another meeting is processing", async ({ launchApp, userDataDir }) => {
  const queue = path.join(userDataDir, "synthetic-queue.json");
  writeFileSync(queue, JSON.stringify({ isProcessing: true, currentJob: "Another meeting" }));
  const { page } = await launchApp({ mockIpc: true, env: {
    ...TRANSFER_ENV, STENOAI_E2E_QUEUE_STATE_PATH: queue,
  } });
  await page.getByRole("button", { name: "Recording options" }).click();
  await expect(page.getByRole("button", { name: "Import Steno package…" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await page.evaluate(() => { window.location.hash = "#/meetings/imported-swift-note_summary.md"; });
  await expect(page.getByTestId("meeting-detail")).toBeVisible();
  await page.getByRole("button", { name: "More options" }).click();
  await expect(page.getByRole("button", { name: "Share Steno package…" })).toBeDisabled();
  writeFileSync(queue, JSON.stringify({ isProcessing: false }));
  await expect(page.getByRole("button", { name: "Share Steno package…" })).toBeEnabled();
});

test("package actions wait for the initial recording status", async ({ launchApp, userDataDir }) => {
  const queue = path.join(userDataDir, "held-queue.json");
  writeFileSync(queue, JSON.stringify({ holdForTransferTest: true }));
  const { app, page } = await launchApp({ mockIpc: true, env: {
    ...TRANSFER_ENV, STENOAI_E2E_QUEUE_STATE_PATH: queue,
  } });
  await page.getByRole("button", { name: "Recording options" }).click();
  await expect(page.getByRole("button", { name: "Import Steno package…" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await page.evaluate(() => { window.location.hash = "#/meetings/imported-swift-note_summary.md"; });
  await expect(page.getByTestId("meeting-detail")).toBeVisible();
  await page.getByRole("button", { name: "More options" }).click();
  await expect(page.getByRole("button", { name: "Share Steno package…" })).toBeDisabled();
  await expect.poll(() => app.evaluate(() => (globalThis as any).__pendingTransferQueue?.length ?? 0)).toBeGreaterThan(0);
  writeFileSync(queue, JSON.stringify({ holdForTransferTest: false }));
  await app.evaluate(() => {
    (globalThis as any).__transferQueueReleased = true;
    for (const resolve of ((globalThis as any).__pendingTransferQueue ?? []).splice(0)) {
      resolve();
    }
  });
  await expect(page.getByRole("button", { name: "Share Steno package…" })).toBeEnabled();
  expect((await page.evaluate(() => (window as any).stenoai.recording.getQueue())).success).toBe(true);
  expect(await app.evaluate(() => ((globalThis as any).__pendingTransferQueue ?? []).length)).toBe(0);
});

/** Drops files with these names (and types) on the window, as a file manager does. */
const dropOnComposer = async (
  page: import("@playwright/test").Page,
  dir: string,
  names: string[],
) => {
  await page.evaluate(() => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.id = "chat-drop-fixture";
    document.getElementById(input.id)?.remove();
    document.body.appendChild(input);
  });
  await page.setInputFiles(
    "#chat-drop-fixture",
    names.map((name) => {
      const file = path.join(dir, name);
      writeFileSync(file, "synthetic T1 bytes");
      return file;
    }),
  );
  await page.evaluate(() => {
    const input = document.querySelector<HTMLInputElement>("#chat-drop-fixture")!;
    const transfer = new DataTransfer();
    for (const file of Array.from(input.files!)) transfer.items.add(file);
    document.querySelector('[aria-label="Ask about your notes"]')!.dispatchEvent(
      new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }),
    );
  });
};

test("importing a package leaves a chat with unsent attachments open", async ({ launchApp, userDataDir }) => {
  const { app, page } = await launchApp({ mockIpc: true, env: TRANSFER_ENV });
  const messages: string[] = [];
  page.on("dialog", (dialog) => { messages.push(dialog.message()); void dialog.accept(); });
  await page.evaluate(() => { window.location.hash = "#/chat"; });
  await expect(page.getByRole("textbox", { name: "Ask about your notes" })).toBeVisible();

  await dropOnComposer(page, userDataDir, ["plan.pdf", "dropped.stenomeeting"]);
  await expect.poll(() => messages).toEqual([expect.stringContaining("The meeting was imported.")]);
  await expect.poll(() => mockCalls(app)).toContain("import-meeting-package");
  await expect(page).toHaveURL(/#\/chat$/);
  await expect(page.getByTestId("chat-attachments-pending").getByTestId("chat-attachment-card")).toContainText("plan.pdf");
});

test("a package dropped on the chat during a recording says why nothing happens", async ({ launchApp, userDataDir }) => {
  const { app, page } = await launchApp({ mockIpc: true, env: {
    ...TRANSFER_ENV, STENOAI_E2E_RENDERER_PLATFORM: "linux",
  } });
  await page.evaluate(() => (window as any).stenoai.recording.start("Synthetic"));
  await page.evaluate(() => { window.location.hash = "#/chat"; });
  await expect(page.getByRole("textbox", { name: "Ask about your notes" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open recording in progress" })).toBeVisible();
  await dropOnComposer(page, userDataDir, ["dropped.stenomeeting"]);
  await expect(page.getByText("Stop recording to import")).toBeVisible();
  await expect(page.getByText("Stop recording to import")).toBeHidden();
  // The next drag ends it at once.
  await dropOnComposer(page, userDataDir, ["dropped.stenomeeting"]);
  await expect(page.getByText("Stop recording to import")).toBeVisible();
  await page.evaluate(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["x"], "plan.pdf", { type: "application/pdf" }));
    window.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: transfer }));
  });
  await expect(page.getByText("Stop recording to import")).toBeHidden({ timeout: 1000 });
  expect(await mockCalls(app)).not.toContain("import-meeting-package");
});
