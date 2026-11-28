<script lang="ts">
	import { onMount } from 'svelte';
	import { resolve } from '$app/paths';
	import ConfirmButton from '#lib/components/ConfirmButton.svelte';
	import {
		applyToAttachments,
		type AttachmentJson,
		type AttachmentOwner
	} from '#lib/live/attachments.ts';
	import { LiveView } from '#lib/live/view.svelte.ts';
	import { act } from '#lib/ui/act.ts';

	type Upload = {
		method: string;
		url: string;
		headers: Record<string, string>;
	};

	let {
		attachments,
		seq,
		owner,
		canEdit,
		actionPath
	}: {
		attachments: AttachmentJson[];
		seq: number;
		owner: AttachmentOwner;
		canEdit: boolean;
		actionPath?: string;
	} = $props();

	const fileHref = (id: number) => resolve('/attachments/[id]', { id: String(id) });
	const STORAGE_RECHECK_MS = 15_000;
	const IMAGES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

	// svelte-ignore state_referenced_locally
	const live = new LiveView<AttachmentJson[]>(seq, attachments, (list, event) =>
		applyToAttachments(list, event, owner)
	);
	$effect(() => live.load(attachments, seq));

	const list = $derived(live.current ?? []);
	const isImage = (a: AttachmentJson) => a.kind === 'file' && IMAGES.includes(a.mime ?? '');
	const images = $derived(list.filter(isImage));
	const chips = $derived(list.filter((a) => !isImage(a)));

	let error = $state('');
	let storage = $state<{ available: boolean; maxBytes: number | null; reason: string }>({
		available: true,
		maxBytes: null,
		reason: ''
	});
	const uploadsOn = $derived(canEdit && storage.available);
	let progress = $state<{ key: number; name: string; percent: number }[]>([]);
	let keys = 0;

	let urlDraft = $state('');
	let titleDraft = $state('');
	let adding = $state(false);

	async function readStorage(): Promise<void> {
		try {
			const response = await fetch('/api/storage');
			if (!response.ok) return;
			const info = (await response.json()) as { available: boolean; maxBytes: number };
			storage = {
				available: info.available,
				maxBytes: info.maxBytes,
				reason: info.available ? '' : storage.reason
			};
		} catch {
			// The panel stays as it was; the next upload reports the failure.
		}
	}

	onMount(() => {
		if (!canEdit) return;
		void readStorage();
		const timer = setInterval(() => {
			if (!storage.available) void readStorage();
		}, STORAGE_RECHECK_MS);
		return () => clearInterval(timer);
	});

	const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

	function size(bytes: number | null): string {
		if (bytes === null) return '';
		if (bytes < 1024) return `${bytes} B`;
		if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
		return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	}

	function put(upload: Upload, file: File, onProgress: (percent: number) => void): Promise<void> {
		return new Promise((done, fail) => {
			const request = new XMLHttpRequest();
			request.open(upload.method, upload.url);
			for (const [name, value] of Object.entries(upload.headers)) {
				if (name.toLowerCase() !== 'content-length') request.setRequestHeader(name, value);
			}
			request.upload.onprogress = (e) => {
				if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
			};
			request.onload = () =>
				request.status >= 200 && request.status < 300
					? done()
					: fail(new Error(`The upload failed (${request.status})`));
			request.onerror = () => fail(new Error('Could not reach the server. Try again.'));
			request.send(file);
		});
	}

	async function upload(file: File): Promise<void> {
		const name = file.name || 'pasted-file';
		const row = { key: ++keys, name, percent: 0 };
		progress = [...progress, row];
		const update = (percent: number) =>
			(progress = progress.map((r) => (r.key === row.key ? { ...r, percent } : r)));
		try {
			if (storage.maxBytes !== null && file.size > storage.maxBytes) {
				throw new Error(`A file can be at most ${storage.maxBytes} bytes`);
			}
			let begun;
			try {
				begun = await act(
					'beginUpload',
					{ filename: name, size: file.size, mime: file.type || 'application/octet-stream' },
					actionPath
				);
			} catch (e) {
				if (storage.available) {
					await readStorage();
					if (!storage.available) storage = { ...storage, reason: messageOf(e) };
				}
				throw e;
			}
			await put(begun.upload as Upload, file, update);
			await act('confirmUpload', { id: begun.id as number }, actionPath);
		} catch (e) {
			error = messageOf(e);
		} finally {
			progress = progress.filter((r) => r.key !== row.key);
		}
	}

	function uploadAll(files: Iterable<File>): void {
		error = '';
		for (const file of files) void upload(file);
	}

	onMount(() => {
		const onPaste = (e: ClipboardEvent) => {
			if (!uploadsOn) return;
			const files = e.clipboardData?.files;
			if (!files || files.length === 0) return;
			e.preventDefault();
			uploadAll(Array.from(files));
		};
		window.addEventListener('paste', onPaste);
		return () => window.removeEventListener('paste', onPaste);
	});

	async function addUrl(): Promise<void> {
		adding = true;
		error = '';
		try {
			await act('addAttachment', { url: urlDraft.trim(), title: titleDraft.trim() }, actionPath);
			urlDraft = '';
			titleDraft = '';
		} catch (e) {
			error = messageOf(e);
		} finally {
			adding = false;
		}
	}

	async function remove(id: number): Promise<void> {
		error = '';
		try {
			await live.mutate(
				(view) => view.filter((a) => a.id !== id),
				() => act('removeAttachment', { id }, actionPath)
			);
		} catch (e) {
			error = messageOf(e);
		}
	}

	let dialog = $state<HTMLDialogElement | null>(null);
	let openId = $state<number | null>(null);
	const at = $derived(images.findIndex((a) => a.id === openId));
	const shown = $derived(at < 0 ? null : images[at]);

	function open(id: number): void {
		openId = id;
		dialog?.showModal();
	}

	function step(by: number): void {
		if (images.length < 2 || at < 0) return;
		openId = images[(at + by + images.length) % images.length].id;
	}

	$effect(() => {
		if (openId !== null && !shown) dialog?.close();
	});
</script>

<section
	class="panel overflow-hidden"
	aria-labelledby="attachments-heading"
	data-testid="attachments"
>
	<h2 id="attachments-heading" class="px-5 pt-4 pb-2 font-bold tracking-tight">
		Attachments <span class="font-normal text-muted">{list.length}</span>
	</h2>
	{#if list.length === 0 && progress.length === 0}
		<p class="px-5 pb-3 text-sm text-muted">No Attachments yet.</p>
	{/if}
	{#if images.length > 0}
		<ul class="grid grid-cols-2 gap-3 px-5 pb-3 sm:grid-cols-3" data-testid="attachment-images">
			{#each images as image (image.id)}
				<li class="grid content-start gap-1" data-testid="attachment" data-id={image.id}>
					<button
						type="button"
						class="thumb"
						aria-label="Open {image.filename}"
						onclick={() => open(image.id)}
					>
						<img src="/attachments/{image.id}" alt={image.filename} loading="lazy" />
					</button>
					<span class="truncate text-xs text-muted">{image.filename}</span>
					{#if canEdit}
						<div>
							<ConfirmButton
								label="Remove"
								confirm="Remove for good"
								quiet
								onconfirm={() => remove(image.id)}
							/>
						</div>
					{/if}
				</li>
			{/each}
		</ul>
	{/if}
	{#if chips.length > 0}
		<ul class="flex flex-wrap gap-2 px-5 pb-3" data-testid="attachment-chips">
			{#each chips as chip (chip.id)}
				<li class="chip" data-testid="attachment" data-id={chip.id}>
					{#if chip.kind === 'url'}
						<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- external address -->
						<a href={chip.url} target="_blank" rel="noopener noreferrer">{chip.title || chip.url}</a
						>
					{:else}
						<a href={fileHref(chip.id)}>{chip.filename}</a>
						<span class="text-xs font-normal text-muted">{size(chip.size)}</span>
					{/if}
					{#if canEdit}
						<ConfirmButton
							label="Remove"
							confirm="Remove for good"
							quiet
							onconfirm={() => remove(chip.id)}
						/>
					{/if}
				</li>
			{/each}
		</ul>
	{/if}
	{#if progress.length > 0}
		<ul class="grid gap-1 px-5 pb-3 text-sm" data-testid="attachment-progress">
			{#each progress as row (row.key)}
				<li class="flex items-center gap-2">
					<span class="truncate">{row.name}</span>
					<progress class="w-32" max="100" value={row.percent} aria-label="Uploading {row.name}"
					></progress>
					<span class="text-xs text-muted">{row.percent}%</span>
				</li>
			{/each}
		</ul>
	{/if}

	{#if canEdit}
		<div class="grid gap-3 border-t border-line p-5">
			<div class="flex flex-wrap items-center gap-2">
				<label class="btn" class:opacity-50={!uploadsOn} class:cursor-not-allowed={!uploadsOn}>
					Add file
					<input
						type="file"
						multiple
						class="sr-only"
						disabled={!uploadsOn}
						onchange={(e) => {
							uploadAll(Array.from(e.currentTarget.files ?? []));
							e.currentTarget.value = '';
						}}
					/>
				</label>
				{#if !storage.available}
					<p class="text-sm text-muted" data-testid="storage-unavailable">
						File uploads are unavailable{storage.reason ? `: ${storage.reason}` : ''}.
					</p>
				{:else}
					<p class="text-xs text-muted">Or paste a file anywhere on this page.</p>
				{/if}
			</div>
			<form
				class="grid gap-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_auto]"
				onsubmit={(e) => {
					e.preventDefault();
					void addUrl();
				}}
			>
				<input
					class="field text-sm"
					type="text"
					aria-label="Attachment URL"
					placeholder="https://"
					maxlength="2000"
					bind:value={urlDraft}
				/>
				<input
					class="field text-sm"
					type="text"
					aria-label="Attachment title (optional)"
					placeholder="Title (optional)"
					maxlength="500"
					bind:value={titleDraft}
				/>
				<button class="btn btn-primary" type="submit" disabled={adding || urlDraft.trim() === ''}
					>Add URL</button
				>
			</form>
			{#if error}<p role="alert" class="error">{error}</p>{/if}
		</div>
	{/if}
</section>

<dialog
	bind:this={dialog}
	class="lightbox"
	data-testid="attachment-lightbox"
	aria-label="Image preview"
	onclose={() => (openId = null)}
	onclick={(e) => e.target === dialog && dialog?.close()}
	onkeydown={(e) => {
		if (e.key === 'ArrowLeft') step(-1);
		else if (e.key === 'ArrowRight') step(1);
	}}
>
	{#if shown}
		<div class="grid gap-3 p-4">
			<img class="preview" src="/attachments/{shown.id}" alt={shown.filename} />
			<div class="flex flex-wrap items-center gap-2 text-sm">
				<span class="mr-auto truncate font-semibold">{shown.filename}</span>
				{#if images.length > 1}
					<button class="btn" type="button" onclick={() => step(-1)}>Previous</button>
					<button class="btn" type="button" onclick={() => step(1)}>Next</button>
				{/if}
				<a class="btn" href={fileHref(shown.id)} target="_blank" rel="noopener noreferrer">Open</a>
				{#if canEdit}
					<ConfirmButton
						label="Remove"
						confirm="Remove for good"
						quiet
						onconfirm={() => remove(shown.id)}
					/>
				{/if}
				<button class="btn btn-quiet" type="button" onclick={() => dialog?.close()}>Close</button>
			</div>
		</div>
	{/if}
</dialog>

<style>
	.thumb {
		display: block;
		aspect-ratio: 4 / 3;
		overflow: hidden;
		border: 1px solid var(--color-line);
		border-radius: 0.6rem;
		background: var(--color-panel-2);
		cursor: zoom-in;
	}

	.thumb img {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}

	.chip {
		display: inline-flex;
		align-items: center;
		gap: 0.5rem;
		padding: 0.15rem 0.35rem 0.15rem 0.75rem;
		border: 1px solid var(--color-line);
		border-radius: 0.75rem;
		background: var(--color-panel-2);
		font-size: 0.85rem;
		font-weight: 600;
	}

	.chip a:hover {
		text-decoration: underline;
	}

	.lightbox {
		max-width: min(92vw, 70rem);
		margin: auto;
		border: 1px solid var(--color-line);
		border-radius: 1rem;
		background: var(--color-panel);
		color: var(--color-ink);
	}

	.lightbox::backdrop {
		background: rgb(0 0 0 / 0.6);
	}

	.preview {
		max-width: 100%;
		max-height: 75vh;
		margin: 0 auto;
		object-fit: contain;
	}
</style>
