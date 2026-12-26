/**
 * Consignment sales on a collection: partners, stock sent, and reports in both styles. Runs in
 * the `mutations` project and puts every row back as it found it.
 */

import type { Page } from '@playwright/test';
import { test, expect, readManifest } from './fixtures';
import { restoreCollections, snapshotCollections, type CollectionSnapshot } from './helpers/db';

const C = readManifest().collections;
const P = C.partner;

let before: CollectionSnapshot;
test.beforeEach(async () => {
  before = await snapshotCollections();
});
test.afterEach(async () => {
  await restoreCollections(before);
});

const at = (query = '') => `/collections/${C.autumn.id}?tab=partners${query}`;
const drawer = (page: Page) => page.getByRole('dialog');
const card = (page: Page, name: string) => page.getByRole('region', { name, exact: true });
/** The row of the partner's stock table for the seeded product: sent, returned, sold, left. */
const holding = (page: Page, name: string) =>
  card(page, name).getByRole('row').filter({ hasText: P.productName });

async function fillLine(page: Page, countLabel: string, count: string, price?: string) {
  const d = drawer(page);
  await d.getByLabel('Product, line 1').selectOption(P.productId);
  await d.getByLabel(`${countLabel}, line 1`).fill(count);
  if (price) await d.getByLabel(/^Price .*, line 1$/).fill(price);
}

/** Saving a report shows what to do about its stock and cost. */
async function closeStockAndCost(page: Page) {
  await expect(drawer(page).getByRole('region', { name: 'Stock to change' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(drawer(page)).toBeHidden();
}

test.describe('partner sales', () => {
  test('running totals count only what is new', async ({ page }) => {
    await page.goto(at());
    await expect(card(page, P.name)).toContainText(P.yours);
    await expect(holding(page, P.name).getByRole('cell').nth(5)).toHaveText(String(P.remaining));

    await page.goto(at('&drawer=report'));
    await fillLine(page, 'Total sold', String(P.sold + 2), '100');
    await drawer(page).getByRole('button', { name: 'Add report' }).click();
    await closeStockAndCost(page);
    await expect(holding(page, P.name).getByRole('cell').nth(4)).toHaveText(String(P.sold + 2));
    await expect(holding(page, P.name).getByRole('cell').nth(5)).toHaveText(
      String(P.remaining - 2)
    );

    // A second report to the same date would count twice.
    await page.goto(at('&drawer=report'));
    await fillLine(page, 'Total sold', '20', '100');
    await drawer(page).getByRole('button', { name: 'Add report' }).click();
    await expect(drawer(page).getByRole('alert')).toContainText('already a report');
  });

  test('a new partner reporting new sales: stock out, then a report', async ({ page }) => {
    await page.goto(at('&drawer=partner'));
    let d = drawer(page);
    await d.getByLabel('Name', { exact: true }).fill('E2E Stockist');
    await d.getByLabel('They keep (%)').fill('40');
    await d.getByRole('button', { name: 'Add partner' }).click();
    await expect(d).toBeHidden();

    await page.goto(at('&drawer=stock'));
    d = drawer(page);
    await d.getByLabel('Partner').selectOption({ label: 'E2E Stockist' });
    await fillLine(page, 'Units', '6');
    await d.getByRole('button', { name: 'Save' }).click();
    await expect(d).toBeHidden();

    await page.goto(at('&drawer=report'));
    d = drawer(page);
    await d.getByLabel('Partner').selectOption({ label: 'E2E Stockist' });
    await fillLine(page, 'Sold', '2', '50');
    await d.getByRole('button', { name: 'Add report' }).click();
    await closeStockAndCost(page);

    await expect(holding(page, 'E2E Stockist').getByRole('cell').nth(5)).toHaveText('4');
    // 2 at £50, less their 40%.
    await expect(card(page, 'E2E Stockist')).toContainText('£60.00');
  });

  test('deleting a report works the running totals out again', async ({ page }) => {
    await page.goto(at());
    // The oldest report (4 of the 7): without it, the later total of 7 still says 7 sold.
    await card(page, P.name)
      .getByRole('button', { name: /^Delete report/ })
      .last()
      .click();
    await drawer(page).getByRole('button', { name: 'Delete' }).click();
    await expect(drawer(page)).toBeHidden();
    await expect(card(page, P.name).getByRole('button', { name: /^Delete report/ })).toHaveCount(1);
    await expect(holding(page, P.name).getByRole('cell').nth(4)).toHaveText(String(P.sold));
  });
});

test.describe('partner reports from a message', () => {
  test('the draft is checked, saved, and keeps the original', async ({ page }) => {
    await page.goto(at('&drawer=report'));
    const d = drawer(page);
    await d.getByLabel('Their message').fill('nine cardigans so far');
    await d.getByRole('button', { name: 'Read it' }).click();
    await expect(d.getByRole('status')).toContainText('stand-in');
    await expect(d.getByLabel('Total sold, line 1')).toHaveValue('9');
    await d.getByRole('button', { name: 'Add report' }).click();
    await closeStockAndCost(page);
    await expect(holding(page, P.name).getByRole('cell').nth(4)).toHaveText('9');

    const newest = card(page, P.name).locator('details').first();
    await newest.locator('summary').click();
    const link = newest.getByRole('link', { name: 'Original: message.txt' });
    const download = page.waitForEvent('download');
    await link.click();
    expect((await download).suggestedFilename()).toBe('message.txt');

    // The same message again is pointed out.
    await page.goto(at('&drawer=report'));
    await drawer(page).getByLabel('Their message').fill('nine cardigans so far');
    await drawer(page).getByRole('button', { name: 'Read it' }).click();
    await expect(drawer(page).getByRole('status')).toContainText('entered before');
  });

  test('a line needs a price', async ({ page }) => {
    await page.goto(at('&drawer=partner'));
    await drawer(page).getByLabel('Name', { exact: true }).fill('E2E No Price');
    await drawer(page).getByRole('button', { name: 'Add partner' }).click();
    await expect(drawer(page)).toBeHidden();
    await page.goto(at('&drawer=report'));
    await drawer(page).getByLabel('Partner').selectOption({ label: 'E2E No Price' });
    await fillLine(page, 'Sold', '1');
    await drawer(page).getByRole('button', { name: 'Add report' }).click();
    await expect(drawer(page).getByRole('alert')).toContainText('enter the price');
  });
});

test.describe('partner payments', () => {
  test('a payment is linked, lowers what is owed, and can be unlinked', async ({ page }) => {
    await page.goto(at());
    const balance = card(page, P.name).getByTestId('partner-balance');
    await expect(balance).toContainText(`Paid ${P.paid}`);
    await expect(balance).toContainText(`${P.owed} still owed`);

    await card(page, P.name).getByRole('button', { name: 'Link a payment' }).click();
    const d = drawer(page);
    // The newest money in: the seeded link is one of these, so take another.
    await d.getByRole('list', { name: 'Money received' }).getByRole('radio').nth(1).check();
    await d.getByLabel(/^Paid off/).fill('100');
    await d.getByRole('button', { name: 'Link payment' }).click();
    await expect(d).toBeHidden();
    await expect(balance).toContainText('£225.00 still owed');

    await card(page, P.name)
      .getByRole('button', { name: /^Unlink £100\.00/ })
      .click();
    await drawer(page).getByRole('button', { name: 'Delete' }).click();
    await expect(balance).toContainText(`${P.owed} still owed`);
  });

  test('more than the payment was cannot be linked', async ({ page }) => {
    await page.goto(at(`&drawer=payment&item=${P.id}`));
    const d = drawer(page);
    await d.getByRole('list', { name: 'Money received' }).getByRole('radio').nth(1).check();
    await d.getByLabel(/^Paid off/).fill('99999999');
    await d.getByRole('button', { name: 'Link payment' }).click();
    await expect(d.getByRole('alert')).toContainText('more than is left');
  });
});

test.describe('cost of goods', () => {
  const addReport = async (page: Page, total: string) => {
    await page.goto(at('&drawer=report'));
    await fillLine(page, 'Total sold', total, '100');
    await drawer(page).getByRole('button', { name: 'Add report' }).click();
  };
  const newest = (page: Page) =>
    card(page, P.name)
      .getByRole('button', { name: /^Stock and cost for report/ })
      .first();

  test('a saved report says what to take off, and records its cost on approval', async ({
    page,
  }) => {
    await addReport(page, String(P.sold + 2));
    const d = drawer(page);
    await expect(d.getByRole('region', { name: 'Stock to change' })).toContainText(
      `Take off 2 × ${P.productName}`
    );
    await d.getByLabel(/^Unit cost of/).fill('20');
    await d.getByRole('button', { name: 'Record £40.00' }).click();
    await expect(d).toBeHidden();
    await expect(newest(page)).toHaveText('Cost £40.00');

    await newest(page).click();
    await drawer(page).getByRole('button', { name: 'Remove cost entry' }).click();
    await expect(drawer(page)).toBeHidden();
    await expect(newest(page)).toHaveText('Stock and cost');
  });

  test('a report with a recorded cost can still be deleted', async ({ page }) => {
    await addReport(page, String(P.sold + 1));
    await drawer(page)
      .getByLabel(/^Unit cost of/)
      .fill('15');
    await drawer(page).getByRole('button', { name: 'Record £15.00' }).click();
    await expect(newest(page)).toHaveText('Cost £15.00');

    await card(page, P.name)
      .getByRole('button', { name: /^Delete report/ })
      .first()
      .click();
    await expect(drawer(page)).toContainText('cost entry is reversed');
    await drawer(page).getByRole('button', { name: 'Delete' }).click();
    await expect(drawer(page)).toBeHidden();
    await expect(card(page, P.name).getByRole('button', { name: /^Delete report/ })).toHaveCount(2);
  });
});
