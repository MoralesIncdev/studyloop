import { test, expect, type Page } from "@playwright/test";

async function openFixture(page: Page) {
  await page.goto("/#/library");
  await page.getByRole("button", { name: /Study Loop Smoke Fixture/ }).click();
  await expect(page.locator("video")).toBeVisible();
  await expect(page.getByRole("slider", { name: "Seek" })).toBeVisible();
}

test("pane grip remains usable through empty transport padding", async ({ page }) => {
  await openFixture(page);
  await page.getByRole("button", { name: "Edit layout" }).click();
  const pane = page.locator('[data-pane="note"]');
  const frame = page.locator('[class*="playerFrame"]');
  const initial = await pane.boundingBox();
  const frameBox = await frame.boundingBox();
  if (!initial || !frameBox) throw new Error("Missing pane or player frame");

  // Move the pane to the bottom center: its grip now overlaps the empty
  // transport padding. The original smoke deliberately moved away from it.
  await page.mouse.move(initial.x + 24, initial.y + 8);
  await page.mouse.down();
  await page.mouse.move(frameBox.x + frameBox.width / 2 - initial.width / 2 + 24,
    frameBox.y + frameBox.height - initial.height + 8, { steps: 12 });
  await page.mouse.up();
  const before = await pane.boundingBox();
  const grip = await pane.locator('[title="Resize"]').boundingBox();
  if (!before || !grip) throw new Error("Missing moved pane or grip");
  expect(frameBox.y + frameBox.height - (grip.y + grip.height / 2)).toBeLessThan(20);

  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2 + 90, grip.y + grip.height / 2 - 20, { steps: 8 });
  await page.mouse.up();
  const after = await pane.boundingBox();
  if (!after) throw new Error("Missing resized pane");
  expect(after.width - before.width, "the bottom scrim must not eat the resize gesture").toBeGreaterThan(60);

  await page.reload();
  await expect(pane).toBeVisible();
  const restored = await pane.boundingBox();
  if (!restored) throw new Error("Missing restored pane");
  expect(Math.abs(restored.width - after.width), "resize persists after reload").toBeLessThan(4);

  // The same chrome must still own its real controls.
  const chapters = page.getByRole("button", { name: "Chapters", exact: true });
  await chapters.click();
  await expect(chapters).toHaveAttribute("aria-pressed", "true");
  await chapters.click();
  await expect(chapters).toHaveAttribute("aria-pressed", "false");
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
  const seek = page.getByRole("slider", { name: "Seek" });
  const seekBox = await seek.boundingBox();
  if (!seekBox) throw new Error("Missing seek rail");
  await seek.click({ position: { x: seekBox.width * 0.05, y: seekBox.height / 2 } });
  await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0.5);
  await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => v.currentTime)).toBeLessThan(1.5);
});

test("idle hidden timeline markers pass clicks through to the footage", async ({ page }) => {
  await openFixture(page);
  const video = page.locator("video");
  // This right-hand marker has clear footage beneath it; the center marker
  // overlaps the self-test pane, which correctly owns its own clicks.
  const marker = page.getByRole("button", { name: "Concept: Step through to mount at 0:10", exact: true });
  await page.getByRole("button", { name: "Play", exact: true }).click();
  const box = await marker.boundingBox();
  if (!box) throw new Error("Missing concept marker");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const scrim = page.locator('[class*="scrim"]').first();
  await expect.poll(() => scrim.evaluate((el) => getComputedStyle(el).opacity), { timeout: 6_000 }).toBe("0");

  // No mouse movement: moving first would legitimately reveal the controls.
  // The click on an idle, invisible marker belongs to the video below it.
  await page.mouse.down();
  await page.mouse.up();
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
  await expect(page.getByRole("button", { name: "A-B loop", exact: true })).toHaveAttribute("data-ab-step", "0");
});
