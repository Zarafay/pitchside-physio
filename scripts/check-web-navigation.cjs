// Run against a local production build with Chrome and Playwright available.
// npm run build && npm start --workspace @pitchside/web
// node --test scripts/check-web-navigation.cjs
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");

const base = "http://127.0.0.1:" + Number(process.env.PORT || 3008);

test("Pitchside navigation responds before slow routes and data arrive", async (t) => {
  const browser = await chromium.launch({ channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: "block" });
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const routes = Promise.withResolvers();
  const results = Promise.withResolvers();
  let sessionChecks = 0;

  // Hold the actual responses until the UI has acknowledged the navigation.
  // No live services, accounts or clock-based performance assertions.
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== base || request.method() !== "GET") return route.abort();
    if (url.pathname.startsWith("/api/")) {
      switch (url.pathname) {
        case "/api/v1/me":
          sessionChecks++;
          return route.fulfill({ status: 403, json: {} });
        case "/api/v1/content":
          return route.fulfill({ json: { values: {} } });
        case "/api/v1/jobs":
          return route.fulfill({ json: [] });
        case "/api/v1/jobs/search":
          await results.promise;
          return route.fulfill({ json: { items: [], next_cursor: null } });
        default:
          return route.fulfill({ status: 404, json: {} });
      }
    }
    if (request.headers().rsc) await routes.promise;
    return route.continue();
  });

  const feedback = page
    .locator(".navigation-progress:visible, .route-loading:visible")
    .first();
  const ready = () => feedback.waitFor({ state: "hidden" });
  const link = (name) =>
    page.getByRole("banner").getByRole("link", { name, exact: true });
  const heading = (name) =>
    page.getByRole("heading", { name, exact: true }).waitFor();

  await page.goto(base, { waitUntil: "domcontentloaded" });
  await page
    .getByText("No opportunities are currently listed", { exact: false })
    .waitFor();
  // The open list must follow the field while the page scrolls.
  const county = page.getByRole("combobox", { name: "Location" });
  const list = page.getByRole("listbox");
  async function position(y) {
    await county.evaluate((button, y) => {
      window.scrollBy({
        top: button.getBoundingClientRect().top - y,
        behavior: "instant",
      });
    }, y);
  }
  await position(560);
  await county.click();
  await list.waitFor();
  const above = await list.boundingBox();
  assert.ok(
    above.y >= 0 &&
      Math.abs(above.y + above.height + 6 - (await county.boundingBox()).y) < 1,
  );
  await position(100);
  await page.waitForFunction(() => {
    const anchor = document.querySelector(
      '[aria-expanded="true"][role="combobox"]',
    );
    const menu = document.querySelector('[role="listbox"]');
    return (
      menu &&
      anchor &&
      Math.abs(
        menu.getBoundingClientRect().top -
          anchor.getBoundingClientRect().bottom -
          6,
      ) < 1
    );
  });
  const scroll = await page.evaluate(() => window.scrollY);
  await county.press("End");
  assert.ok(await list.evaluate((el) => el.scrollTop > 0));
  assert.equal(await page.evaluate(() => window.scrollY), scroll);
  await county.press("Enter");
  assert.equal(await county.innerText(), "Wicklow");
  await county.click();
  await county.press("Escape");
  await list.waitFor({ state: "hidden" });
  assert.equal(await county.innerText(), "Wicklow");
  await link("Log in").click();
  await feedback.waitFor();
  await link("Get started").click();
  routes.resolve();
  await heading("Join the sidelines.");
  await ready();
  assert.equal(page.url(), base + "/register");

  await link("Log in").click();
  await heading("Welcome back.");
  await page.goBack();
  await heading("Join the sidelines.");
  await page.goForward();
  await heading("Welcome back.");
  await ready();

  await link("Find work").click();
  await heading("Great work. Right on your doorstep.");
  await page.locator(".listings-layout [role=status]").waitFor();
  results.resolve();
  await heading("No opportunities match yet");
  await ready();
  assert.equal(sessionChecks, 1);

  await page.setViewportSize({ width: 390, height: 844 });
  const menu = page.getByRole("button", { name: "Toggle navigation" });
  await menu.click();
  await link("Log in").click();
  await heading("Welcome back.");
  await ready();
  assert.equal(await menu.getAttribute("aria-expanded"), "false");
  assert.deepEqual(errors, []);
});
