import type { Page } from '@playwright/test';
import { expect, live, signIn, test } from './fixtures/ui.ts';
import { uniqueName } from './support/http.ts';

const PNG = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
	'base64'
);

const png = (name: string) => ({ name, mimeType: 'image/png', buffer: PNG });

async function storageReady(page: Page) {
	await expect
		.poll(async () => (await (await page.request.get('/api/storage')).json()).available, {
			timeout: 30_000
		})
		.toBe(true);
}

async function paste(page: Page, file: { name: string; type: string; text: string }) {
	return page.evaluate((f) => {
		const data = new DataTransfer();
		data.items.add(new File([f.text], f.name, { type: f.type }));
		const event = new ClipboardEvent('paste', {
			clipboardData: data,
			bubbles: true,
			cancelable: true
		});
		document.body.dispatchEvent(event);
		return event.defaultPrevented;
	}, file);
}

const naturalWidth = (img: import('@playwright/test').Locator) =>
	img.evaluate((el: HTMLImageElement) => el.naturalWidth);

test.describe('attachments', () => {
	test('an editor uploads an image, sees it in the grid and opens it in the lightbox', async ({
		page,
		ui
	}) => {
		const p = await ui.realm();
		const t = await ui.labour(p.id, { title: 'With files' });
		await storageReady(page);
		await page.goto(`/l/${t.key}`);
		await live(page);

		const panel = page.getByTestId('attachments');
		await expect(panel).toContainText('No Attachments yet.');
		await panel.getByLabel('Add file').setInputFiles(png('pixel.png'));

		const thumb = panel.getByTestId('attachment-images').getByRole('img', { name: 'pixel.png' });
		await expect(thumb).toBeVisible();
		await expect.poll(() => naturalWidth(thumb)).toBeGreaterThan(0);
		await expect(panel.getByTestId('attachment-progress')).toHaveCount(0);

		await panel.getByRole('button', { name: 'Open pixel.png' }).click();
		const box = page.getByTestId('attachment-lightbox');
		await expect(box).toBeVisible();
		const big = box.getByRole('img', { name: 'pixel.png' });
		await expect(big).toHaveAttribute('src', /^\/attachments\/\d+$/);
		await expect.poll(() => naturalWidth(big)).toBeGreaterThan(0);

		await page.keyboard.press('Escape');
		await expect(box).toBeHidden();
	});

	test('paste uploads files from the clipboard and leaves text alone', async ({ page, ui }) => {
		const p = await ui.realm();
		const t = await ui.labour(p.id, { title: 'Paste here' });
		await storageReady(page);
		await page.goto(`/l/${t.key}`);
		await live(page);

		const panel = page.getByTestId('attachments');
		const handled = await paste(page, { name: 'notes.txt', type: 'text/plain', text: 'hello' });
		expect(handled).toBe(true);
		const chip = panel.getByTestId('attachment-chips').getByRole('link', { name: 'notes.txt' });
		await expect(chip).toHaveAttribute('href', /^\/attachments\/\d+$/);

		const textOnly = await page.evaluate(() => {
			const data = new DataTransfer();
			data.setData('text/plain', 'just words');
			const event = new ClipboardEvent('paste', {
				clipboardData: data,
				bubbles: true,
				cancelable: true
			});
			document.body.dispatchEvent(event);
			return event.defaultPrevented;
		});
		expect(textOnly).toBe(false);
		await expect(panel.getByTestId('attachment')).toHaveCount(1);
	});

	test('an editor adds a url and removes it, and the removal survives a reload', async ({
		page,
		ui
	}) => {
		const p = await ui.realm();
		const t = await ui.labour(p.id, { title: 'Links' });
		await page.goto(`/l/${t.key}`);
		await live(page);

		const panel = page.getByTestId('attachments');
		await panel.getByLabel('Attachment URL').fill('https://example.test/spec');
		await panel.getByLabel('Attachment title (optional)').fill('The spec');
		await panel.getByRole('button', { name: 'Add URL' }).click();

		const chip = panel.getByRole('link', { name: 'The spec' });
		await expect(chip).toHaveAttribute('href', 'https://example.test/spec');
		await expect(chip).toHaveAttribute('target', '_blank');
		await expect(panel.getByLabel('Attachment URL')).toHaveValue('');

		const item = panel.getByTestId('attachment');
		await item.getByRole('button', { name: 'Remove' }).click();
		await item.getByRole('button', { name: 'Remove for good' }).click();
		await expect(panel.getByTestId('attachment')).toHaveCount(0);
		await expect(panel).toContainText('No Attachments yet.');

		await page.reload();
		await expect(page.getByTestId('attachments')).toContainText('No Attachments yet.');
	});

	test('a bad url shows the error in the panel', async ({ page, ui }) => {
		const p = await ui.realm();
		const t = await ui.labour(p.id, { title: 'Bad link' });
		await page.goto(`/l/${t.key}`);
		await live(page);

		const panel = page.getByTestId('attachments');
		await panel.getByLabel('Attachment URL').fill('not a url');
		await panel.getByRole('button', { name: 'Add URL' }).click();
		await expect(panel.getByRole('alert')).toBeVisible();
		await expect(panel.getByTestId('attachment')).toHaveCount(0);
	});

	test('a viewer sees Attachments but cannot add, remove or paste', async ({
		page,
		browser,
		ui
	}) => {
		const p = await ui.realm();
		const t = await ui.labour(p.id, { title: 'Look only' });
		await page.goto(`/l/${t.key}`);
		await live(page);
		await storageReady(page);
		await page.getByLabel('Attachment URL').fill('https://example.test/seen');
		await page.getByRole('button', { name: 'Add URL' }).click();
		await page.getByLabel('Add file').setInputFiles(png('seen.png'));
		await expect(page.getByTestId('attachment')).toHaveCount(2);

		const username = uniqueName('vic');
		const email = `${username}@e2e.test`;
		const user = await ui.human(username, 'Vic Viewer', email);
		await ui.join(p.id, user.id, 'viewer');
		const viewer = await signIn(browser, email);
		await viewer.page.goto(`/l/${t.key}`);
		await live(viewer.page);

		const panel = viewer.page.getByTestId('attachments');
		await expect(panel.getByTestId('attachment-images').getByRole('img')).toBeVisible();
		await expect(panel.getByRole('link', { name: 'https://example.test/seen' })).toBeVisible();
		await expect(panel.getByLabel('Add file')).toHaveCount(0);
		await expect(panel.getByLabel('Attachment URL')).toHaveCount(0);
		await expect(panel.getByRole('button', { name: 'Remove' })).toHaveCount(0);

		const handled = await paste(viewer.page, { name: 'no.txt', type: 'text/plain', text: 'x' });
		expect(handled).toBe(false);
		await expect(panel.getByTestId('attachment')).toHaveCount(2);
		await viewer.context.close();
	});

	test('unavailable storage disables file upload with a message and keeps urls working', async ({
		page,
		ui
	}) => {
		await page.route('**/api/storage', (route) =>
			route.fulfill({
				json: { driver: 'local', available: false, maxBytes: 1000 }
			})
		);
		const p = await ui.realm();
		const t = await ui.labour(p.id, { title: 'No disk' });
		await page.goto(`/l/${t.key}`);
		await live(page);

		const panel = page.getByTestId('attachments');
		await expect(panel.getByTestId('storage-unavailable')).toContainText(
			'File uploads are unavailable'
		);
		await expect(panel.getByLabel('Add file')).toBeDisabled();
		const handled = await paste(page, { name: 'a.txt', type: 'text/plain', text: 'x' });
		expect(handled).toBe(false);
		await expect(panel.getByTestId('attachment')).toHaveCount(0);

		await panel.getByLabel('Attachment URL').fill('https://example.test/still');
		await panel.getByRole('button', { name: 'Add URL' }).click();
		await expect(panel.getByRole('link', { name: 'https://example.test/still' })).toBeVisible();
	});

	test('another member sees an Attachment appear and disappear live', async ({
		page,
		other,
		ui
	}) => {
		const p = await ui.realm();
		const t = await ui.labour(p.id, { title: 'Shared' });
		await page.goto(`/l/${t.key}`);
		await other.page.goto(`/l/${t.key}`);
		await live(page);
		await live(other.page);

		await page.getByLabel('Attachment URL').fill('https://example.test/live');
		await page.getByLabel('Attachment title (optional)').fill('Live link');
		await page.getByRole('button', { name: 'Add URL' }).click();
		const seen = other.page.getByTestId('attachments').getByRole('link', { name: 'Live link' });
		await expect(seen).toBeVisible();

		await page.getByRole('button', { name: 'Remove' }).click();
		await page.getByRole('button', { name: 'Remove for good' }).click();
		await expect(seen).toHaveCount(0);
		await expect(other.page.getByTestId('attachments')).toContainText('No Attachments yet.');
	});

	test('a Scroll page takes a url and an image upload', async ({ page, ui }) => {
		const p = await ui.realm();
		await ui.scroll(p.id, 'Runbook');
		await storageReady(page);
		await page.goto(`/r/${p.key}/s/runbook`);
		await live(page);

		const panel = page.getByTestId('attachments');
		await panel.getByLabel('Attachment URL').fill('https://example.test/runbook');
		await panel.getByRole('button', { name: 'Add URL' }).click();
		await expect(panel.getByRole('link', { name: 'https://example.test/runbook' })).toBeVisible();

		await panel.getByLabel('Add file').setInputFiles(png('diagram.png'));
		const thumb = panel.getByTestId('attachment-images').getByRole('img', { name: 'diagram.png' });
		await expect(thumb).toBeVisible();
		await expect.poll(() => naturalWidth(thumb)).toBeGreaterThan(0);

		await page.reload();
		await expect(page.getByTestId('attachments').getByTestId('attachment')).toHaveCount(2);
	});

	test('the lightbox steps between images with the arrow keys', async ({ page, ui }) => {
		const p = await ui.realm();
		const t = await ui.labour(p.id, { title: 'Gallery' });
		await storageReady(page);
		await page.goto(`/l/${t.key}`);
		await live(page);

		const panel = page.getByTestId('attachments');
		await panel.getByLabel('Add file').setInputFiles([png('one.png'), png('two.png')]);
		await expect(panel.getByTestId('attachment-images').getByRole('img')).toHaveCount(2);

		await panel.getByRole('button', { name: 'Open one.png' }).click();
		const box = page.getByTestId('attachment-lightbox');
		const name = box.locator('span.truncate');
		const first = await name.textContent();
		await page.keyboard.press('ArrowRight');
		await expect(name).not.toHaveText(first!);
		await page.keyboard.press('ArrowLeft');
		await expect(name).toHaveText(first!);
		await box.getByRole('button', { name: 'Close' }).click();
		await expect(box).toBeHidden();
	});

	test('a beginUpload storage error disables file upload and keeps urls working', async ({
		page,
		ui
	}) => {
		const p = await ui.realm();
		const t = await ui.labour(p.id, { title: 'Disk fails' });
		await storageReady(page);
		await page.goto(`/l/${t.key}`);
		await live(page);

		await page.route(
			(url) => url.search === '?/beginUpload',
			(route) =>
				route.fulfill({
					json: {
						type: 'failure',
						status: 503,
						data: JSON.stringify([{ scope: 1, error: 2 }, 'attachment', 'storage is not started'])
					}
				})
		);
		await page.route('**/api/storage', (route) =>
			route.fulfill({ json: { driver: 'local', available: false, maxBytes: 1000 } })
		);

		const panel = page.getByTestId('attachments');
		await panel.getByLabel('Add file').setInputFiles(png('late.png'));
		await expect(panel.getByTestId('storage-unavailable')).toContainText(
			'File uploads are unavailable: storage is not started'
		);
		await expect(panel.getByLabel('Add file')).toBeDisabled();
		await expect(panel.getByTestId('attachment')).toHaveCount(0);

		await panel.getByLabel('Attachment URL').fill('https://example.test/after');
		await panel.getByRole('button', { name: 'Add URL' }).click();
		await expect(panel.getByRole('link', { name: 'https://example.test/after' })).toBeVisible();
	});

	test('a failed upload shows its error and lists nothing', async ({ page, ui }) => {
		const p = await ui.realm();
		const t = await ui.labour(p.id, { title: 'Upload fails' });
		await storageReady(page);
		await page.goto(`/l/${t.key}`);
		await live(page);

		await page.route('**/api/storage/local/**', (route) =>
			route.request().method() === 'PUT'
				? route.fulfill({ status: 500, body: 'boom' })
				: route.fallback()
		);

		const panel = page.getByTestId('attachments');
		await panel.getByLabel('Add file').setInputFiles(png('broken.png'));
		await expect(panel.getByRole('alert')).toContainText('The upload failed (500)');
		await expect(panel.getByTestId('attachment')).toHaveCount(0);
		await expect(panel.getByTestId('attachment-progress')).toHaveCount(0);
		await expect(panel.getByLabel('Add file')).toBeEnabled();
	});

	test('removing an image takes it out of the grid', async ({ page, ui }) => {
		const p = await ui.realm();
		const t = await ui.labour(p.id, { title: 'Prune' });
		await storageReady(page);
		await page.goto(`/l/${t.key}`);
		await live(page);

		const panel = page.getByTestId('attachments');
		await panel.getByLabel('Add file').setInputFiles([png('keep.png'), png('drop.png')]);
		const grid = panel.getByTestId('attachment-images');
		await expect(grid.getByRole('img')).toHaveCount(2);

		const tile = grid.getByTestId('attachment').filter({ hasText: 'drop.png' });
		await tile.getByRole('button', { name: 'Remove' }).click();
		await tile.getByRole('button', { name: 'Remove for good' }).click();
		await expect(grid.getByRole('img')).toHaveCount(1);
		await expect(grid.getByRole('img', { name: 'keep.png' })).toBeVisible();

		await page.reload();
		await expect(page.getByTestId('attachment-images').getByRole('img')).toHaveCount(1);
	});
});
