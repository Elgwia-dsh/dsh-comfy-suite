import { errorMessage, readJsonBody, readRawBody, sameOrigin, sendJson } from './http.js';
import { analyzeWorkflowParameters, comboChildInfo, inputOptions, numberSpecOf, refreshParameterMetadata, uploadKindOf } from './params.js';
import { collectMedia, historyErrorMessage, mediaProxyUrl } from './comfyui.js';
import { MAX_ASSET_BYTES, SKILL_MAIN, SKILL_PRESET_DIRS, joinFrontmatter, splitFrontmatter } from './skillpack.js';
import { MAX_IMPORT_BYTES, analyzeImportPackage, applyImportPackage, buildExportPackage } from './transfer.js';
import { unlink } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
/** Socket-level failure codes that mean "nothing is listening there". */
const OFFLINE_CODES = new Set([
    'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND',
    'EAI_AGAIN', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
]);
/**
 * Classify a failed connection probe.
 *
 * `fetch failed` says nothing a user can act on; the socket code underneath
 * does. `offline` marks the everyday case — the port is closed or the host is
 * unreachable, i.e. ComfyUI is not running — which the client renders as a calm
 * "not started" banner instead of an error. A real fault (401, 404, TLS) keeps
 * `offline: false` and its own message.
 */
function classifyConnectFailure(error) {
    const codes = [];
    const collect = (value) => {
        if (value === null || typeof value !== 'object')
            return;
        if (typeof value.code === 'string' && value.code !== '')
            codes.push(value.code);
        if (Array.isArray(value.errors))
            for (const inner of value.errors)
                collect(inner);
    };
    collect(error !== null && typeof error === 'object' ? error.cause : undefined);
    collect(error);
    const offlineCode = codes.find((code) => OFFLINE_CODES.has(code)) ?? '';
    return {
        offline: offlineCode !== '',
        code: offlineCode !== '' ? offlineCode : (codes[0] ?? ''),
    };
}
/**
 * Rebuild an asset's media URLs from the stored file references.
 *
 * Records written before the media proxy addressed files directly carry
 * prompt/node/index URLs, which only resolve while ComfyUI still has that run
 * in its in-memory /history — a server restart or a "clear history" click
 * makes every one of them 404 ("source file evicted"), even though the files
 * are untouched in the output directory. Healing them on read fixes the whole
 * back catalogue without rewriting the stored index.
 */
function healAssetUrls(assets) {
    return assets.map((asset) => ({
        ...asset,
        media: asset.media.map((item) => (item.filename === '' ? item : { ...item, url: mediaProxyUrl(item) })),
    }));
}
/**
 * Directories this machine may delete generated files from.
 *
 * Only explicit configuration counts: `comfyui.outputDir` and the `output`
 * subdirectory of each configured `comfyuiDirs` entry. A path reported by
 * ComfyUI (`fullpath` in /history outputs) is never used to derive a
 * deletion root — a remote or compromised server could otherwise name any
 * local file and have the panel's delete action unlink it.
 */
export function resolveOutputDirs(configured, comfyuiDirs) {
    const roots = [];
    const add = (dir) => {
        const resolved = resolve(dir);
        if (!roots.some((entry) => entry.toLowerCase() === resolved.toLowerCase()))
            roots.push(resolved);
    };
    const out = typeof configured === 'string' ? configured.trim() : '';
    if (out !== '' && isAbsolute(out))
        add(out);
    if (Array.isArray(comfyuiDirs)) {
        for (const dir of comfyuiDirs) {
            if (typeof dir === 'string' && dir.trim() !== '' && isAbsolute(dir.trim()))
                add(join(dir.trim(), 'output'));
        }
    }
    return roots;
}
/** Delete one generated file under an allowed output root. Returns 'deleted',
 * 'missing' (already gone — the record still goes), or 'skipped' when the
 * reference does not resolve inside any allowed root. */
export async function deleteOutputFile(roots, ref) {
    // 'temp' and 'input' live in sibling directories that this mapping does not
    // cover; only outputs are ours to remove.
    if (ref.filename === '' || (ref.type !== '' && ref.type !== 'output'))
        return 'skipped';
    for (const root of roots) {
        const target = resolve(join(root, ref.subfolder, ref.filename));
        // Path-traversal guard: a crafted subfolder/filename must not reach outside.
        const rel = relative(root, target);
        if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('..'))
            continue;
        try {
            await unlink(target);
            return 'deleted';
        }
        catch (error) {
            if (error.code === 'ENOENT')
                return 'missing';
            throw error;
        }
    }
    return 'skipped';
}
const VIDEO_EXT = /\.(mp4|webm|mov|mkv|avi|m4v)$/i;
const AUDIO_EXT = /\.(mp3|wav|ogg|flac|m4a|aac|opus)$/i;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|tiff?|avif)$/i;
/** The media kind of a file name, falling back to the loader's own kind when
 * the extension says nothing. */
function mediaKindOfName(name, fallback) {
    if (VIDEO_EXT.test(name))
        return 'video';
    if (AUDIO_EXT.test(name))
        return 'audio';
    if (IMAGE_EXT.test(name))
        return 'image';
    return fallback;
}
/** The file-picker input key of a loader node class, taken from its
 * object_info upload flag (image_upload / video_upload / audio_upload) so a
 * renamed key does not silently empty the load area. */
function loaderInputKey(objectInfo, classType) {
    const def = objectInfo?.[classType];
    const inputs = { ...def?.input?.required, ...def?.input?.optional };
    for (const key of Object.keys(inputs)) {
        if (uploadKindOf(objectInfo, classType, key) !== undefined)
            return key;
    }
    return undefined;
}
function generatedUrlOf(assets, name) {
    for (const asset of assets) {
        for (const item of asset.media) {
            if (item.filename === name && item.url !== undefined)
                return item.url;
        }
    }
    return undefined;
}
function findOutputRef(assets, name) {
    for (const asset of assets) {
        for (const item of asset.media) {
            if (item.filename === name) {
                return { filename: item.filename, subfolder: item.subfolder, type: item.type };
            }
        }
    }
    return undefined;
}
function redact(runtime, apiKey) {
    const config = runtime.getConfig();
    return {
        baseUrl: config.baseUrl,
        apiKeyEnv: config.apiKeyEnv,
        hasApiKey: apiKey !== undefined,
        timeoutMs: config.timeoutMs,
        pollIntervalMs: config.pollIntervalMs,
        maxMediaItems: config.maxMediaItems,
        mediaHost: config.mediaHost,
        comfyuiDirs: config.comfyuiDirs,
        skillsDir: config.skillsDir,
        // The path actually in use, so the page can show where packs land even
        // when skillsDir is empty (the `<dataDir>/skills` default).
        skillsRoot: runtime.skillPacks.root,
        writable: runtime.settingsWritable(),
    };
}
function methodIs(request, method) {
    return request.method === method;
}
/**
 * Video/audio previews cannot render as <img> thumbnails. VHS embeds the
 * companion workflow image (same basename, .png) in the video's `workflow`
 * field; prefer it. Without one, drop the preview entirely.
 */
function previewThumb(preview) {
    if (preview === null || preview.filename === undefined || preview.filename === null)
        return null;
    const isMedia = preview.mediaType === 'gifs' || preview.mediaType === 'video' || preview.mediaType === 'audio'
        || /\.(mp4|webm|mov|mkv|avi|mp3|wav|ogg|flac|m4a|aac|opus)$/i.test(preview.filename);
    if (!isMedia) {
        return { filename: preview.filename, subfolder: preview.subfolder ?? '', type: preview.type ?? 'output', mediaType: preview.mediaType };
    }
    if (typeof preview.workflow === 'string' && preview.workflow !== '' && /\.(png|jpe?g|webp|gif)$/i.test(preview.workflow)) {
        return { filename: preview.workflow, subfolder: preview.subfolder ?? '', type: preview.type ?? 'output', mediaType: 'image' };
    }
    return null;
}
/** Reject non-same-origin requests; returns the parsed body otherwise. */
async function readSameOriginPost(request, response) {
    if (!sameOrigin(request)) {
        sendJson(response, 403, { error: 'forbidden: same-origin requests only' });
        return undefined;
    }
    let body;
    try {
        body = await readJsonBody(request, MAX_JSON_BODY_BYTES);
    }
    catch (error) {
        sendJson(response, error?.status === 413 ? 413 : 400, { error: errorMessage(error) });
        return undefined;
    }
    return (typeof body === 'object' && body !== null ? body : {});
}
/** A JSON control request is small; a 413 here means a client bug or abuse. */
const MAX_JSON_BODY_BYTES = 16 * 1024 * 1024;
/** `/workflows/export` hidden-form body: a short list of workflow ids. */
const MAX_EXPORT_FORM_BYTES = 64 * 1024;
/**
 * Read a binary request body with an explicit cap, answering 413 itself when
 * the sender exceeds it. Returns undefined when a response has been sent.
 */
async function readLimitedRawBody(request, response, limit, message) {
    try {
        return await readRawBody(request, limit);
    }
    catch (error) {
        sendJson(response, 413, { error: message ?? errorMessage(error) });
        return undefined;
    }
}
/**
 * Mount every dsh-comfyui route on the host web server.
 * @returns the disposer, or undefined when no web server is present.
 */
export function mountComfyUIRoutes(ctx, runtime) {
    const webServer = ctx.get('webServer');
    if (webServer === undefined)
        return undefined;
    // Record the browser's request origin on every route so media URLs can use
    // the address the browser actually reached (loopback, LAN IP, or domain).
    // DSH 0.4.1: webServer enforces Host/Origin fence + browser auth according
    // to the route's `auth` policy before the handler is invoked. The old
    // `connection.requestRejection` helper does not exist in 0.4.1 and was a
    // silent no-op, so every route now declares `auth: 'required'` explicitly.
    const register = (spec) => webServer.register({ ...spec, auth: 'required' });

    const withHint = (handler) => {
        return (request, response) => {
            runtime.hostHint.record(request);
            return handler(request, response);
        };
    };
    const disposers = [];
    // Browser self-report: the index.html tap injects a one-line fetch that
    // fires on every page load, so the host hint learns the origin the browser
    // is actually using (e.g. http://100.97.190.89:3080) before any generation
    // — without relying on the panel being opened or media being loaded.
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/ping',
        handler: withHint(async (_request, response) => {
            sendJson(response, 200, { ok: true });
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/config',
        handler: withHint(async (request, response) => {
            if (methodIs(request, 'GET')) {
                const apiKey = await runtime.getApiKey();
                sendJson(response, 200, redact(runtime, apiKey));
                return;
            }
            if (methodIs(request, 'POST')) {
                const body = await readSameOriginPost(request, response);
                if (body === undefined)
                    return;
                const patch = body.patch;
                if (patch === undefined || typeof patch !== 'object' || patch === null) {
                    sendJson(response, 400, { error: 'a patch object is required' });
                    return;
                }
                const result = await runtime.updateConfig(patch);
                if (!result.ok) {
                    sendJson(response, 409, { error: result.error });
                    return;
                }
                const apiKey = await runtime.getApiKey();
                sendJson(response, 200, { ok: true, config: redact(runtime, apiKey) });
                return;
            }
            sendJson(response, 405, { error: 'method not allowed' });
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/test',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'POST')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            if (!sameOrigin(request)) {
                sendJson(response, 403, { error: 'forbidden: same-origin requests only' });
                return;
            }
            const startedAt = Date.now();
            try {
                const client = runtime.createClient(await runtime.getApiKey());
                const stats = await client.systemStats();
                sendJson(response, 200, {
                    ok: true,
                    version: stats.system?.comfyui_version ?? 'unknown',
                    latencyMs: Date.now() - startedAt,
                });
            }
            catch (error) {
                // Name the probed address: a save that never persisted leaves the
                // default 127.0.0.1:8188 in force, and a bare "fetch failed" reads
                // like a network problem with the address the user typed (Issue #11).
                //
                // 2026-11-17: also classify the failure. `fetch failed` is transport
                // jargon, and the everyday case — the port is closed because ComfyUI
                // is not running — was rendered as a red error on panel open. The
                // client now uses `offline`/`code` to say "not started" and offer the
                // launcher, while a real fault (401, wrong path) keeps its own text.
                const failure = classifyConnectFailure(error);
                const baseUrl = runtime.getConfig().baseUrl;
                sendJson(response, 200, {
                    ok: false,
                    offline: failure.offline,
                    code: failure.code,
                    reason: errorMessage(error),
                    error: `${errorMessage(error)}（探测地址 ${baseUrl}）`,
                    baseUrl,
                    latencyMs: Date.now() - startedAt,
                });
            }
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/workflows',
        handler: withHint(async (request, response) => {
            if (methodIs(request, 'GET')) {
                sendJson(response, 200, { workflows: await runtime.listWorkflows() });
                return;
            }
            if (methodIs(request, 'POST')) {
                const body = await readSameOriginPost(request, response);
                if (body === undefined)
                    return;
                if (body.workflow === undefined) {
                    sendJson(response, 400, { error: 'workflow is required' });
                    return;
                }
                const result = await runtime.saveWorkflow({
                    id: typeof body.id === 'string' ? body.id : undefined,
                    name: typeof body.name === 'string' ? body.name : '',
                    description: typeof body.description === 'string' ? body.description : '',
                    workflow: body.workflow,
                    parameters: Array.isArray(body.parameters) ? body.parameters : undefined,
                    tags: Array.isArray(body.tags) ? body.tags.filter((tag) => typeof tag === 'string') : undefined,
                });
                if (!result.ok) {
                    sendJson(response, 400, { error: result.error });
                    return;
                }
                sendJson(response, 200, { ok: true, workflow: result.workflow });
                return;
            }
            sendJson(response, 405, { error: 'method not allowed' });
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/workflows/recognize',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'POST')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            const body = await readSameOriginPost(request, response);
            if (body === undefined)
                return;
            if (body.workflow === undefined || typeof body.workflow !== 'object' || body.workflow === null) {
                sendJson(response, 400, { error: 'workflow is required' });
                return;
            }
            const client = runtime.createClient(await runtime.getApiKey());
            const objectInfo = await runtime.objectInfo(client);
            if (objectInfo === undefined) {
                // Analysing against a missing node table produces parameters with
                // no options/numberKind, which the panel would then *save*: the
                // workflow looks recognised but is subtly broken. Refuse instead.
                sendJson(response, 502, { error: '读不到 ComfyUI 节点定义（/object_info 失败），无法识别参数；确认服务器在线后重试' });
                return;
            }
            const parameters = analyzeWorkflowParameters(body.workflow, objectInfo);
            sendJson(response, 200, { ok: true, parameters });
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/workflows/input-options',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'POST')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            const body = await readSameOriginPost(request, response);
            if (body === undefined)
                return;
            const classType = typeof body.classType === 'string' ? body.classType : '';
            const inputKey = typeof body.inputKey === 'string' ? body.inputKey : '';
            if (classType === '' || inputKey === '') {
                sendJson(response, 400, { error: 'classType and inputKey are required' });
                return;
            }
            const client = runtime.createClient(await runtime.getApiKey());
            const objectInfo = await runtime.objectInfo(client);
            if (objectInfo === undefined) {
                sendJson(response, 502, { error: '读不到 ComfyUI 节点定义（/object_info 失败），下拉选项暂时不可用' });
                return;
            }
            const options = inputOptions(objectInfo, classType, inputKey);
            const child = typeof body.parentValue === 'string'
                ? comboChildInfo(objectInfo, classType, inputKey, body.parentValue)
                : undefined;
            const upload = uploadKindOf(objectInfo, classType, inputKey);
            // Declared INT/FLOAT type: the editor uses it to allow (or round away)
            // decimals instead of assuming every number input is an integer.
            const number = numberSpecOf(objectInfo, classType, inputKey);
            sendJson(response, 200, { ok: true, options: options ?? [], child, upload, number });
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/workflows/refresh-params',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'POST')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            const body = await readSameOriginPost(request, response);
            if (body === undefined)
                return;
            const id = typeof body.id === 'string' && body.id !== '' ? body.id : '';
            if (id === '') {
                sendJson(response, 400, { error: 'id is required' });
                return;
            }
            const saved = await runtime.getWorkflow(id);
            if (saved === undefined) {
                sendJson(response, 404, { error: `workflow "${id}" not found` });
                return;
            }
            // Force TTS-Audio-Suite to rescan its voice library first: the process
            // cache behind object_info's COMBO does not self-heal, so object_info
            // can only report a voice that was added after the cache got invalidated
            // once. Hitting the endpoint with refresh=1 invalidates it, making the
            // options/numberKind read below genuinely current. Best-effort: servers
            // without TTS-Audio-Suite (or unreachable) skip the call.
            await runtime.refreshVoiceLibrary();
            const client = runtime.createClient(await runtime.getApiKey());
            // The rescan above may have changed COMBO contents, so a cached table
            // is stale by definition.
            runtime.invalidateObjectInfo?.();
            const objectInfo = await runtime.objectInfo(client);
            if (objectInfo === undefined) {
                sendJson(response, 502, { error: '读不到 ComfyUI 节点定义（/object_info 失败），参数快照未更新；确认服务器在线后重试' });
                return;
            }
            // Re-derive only the object_info-derived fields; the parameter set
            // (including user-added advanced parameters) is preserved as saved.
            const { parameters, changed } = refreshParameterMetadata(saved.parameters ?? [], objectInfo, saved.workflow);
            const result = await runtime.saveWorkflow({
                id: saved.id,
                name: saved.name,
                description: saved.description,
                workflow: saved.workflow,
                parameters,
                source: saved.source,
                comfyuiFile: saved.comfyuiFile,
                tags: saved.tags,
            });
            if (!result.ok) {
                sendJson(response, 400, { error: result.error });
                return;
            }
            sendJson(response, 200, { ok: true, parameters, changed });
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/loadarea',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'GET')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            try {
                const client = runtime.createClient(await runtime.getApiKey());
                const [objectInfo, slots, assets, sizes] = await Promise.all([
                    runtime.objectInfo(client),
                    runtime.loadSlots(),
                    runtime.listAssets().then(healAssetUrls),
                    runtime.listMediaSizes(),
                ]);
                const files = [];
                const seen = new Set();
                // imported: files visible to the ComfyUI loader nodes (input dir).
                // The input key is read from object_info rather than hard-coded —
                // LoadImage calls it "image", LoadVideo "file", LoadAudio "audio",
                // and guessing wrong silently drops that whole media type from the
                // load area (which is what happened to video).
                const loaderSpecs = [
                    ['LoadImage', 'image'],
                    ['LoadVideo', 'video'],
                    ['LoadAudio', 'audio'],
                ];
                for (const [classType, fallbackKind] of loaderSpecs) {
                    const inputKey = loaderInputKey(objectInfo, classType);
                    if (inputKey === undefined)
                        continue;
                    for (const option of inputOptions(objectInfo, classType, inputKey) ?? []) {
                        const name = String(option);
                        if (seen.has(name))
                            continue;
                        seen.add(name);
                        files.push({
                            // Classify by extension first: ComfyUI lists an .mp4 under
                            // LoadAudio too (it can pull the audio track), and whichever
                            // loader happened to be scanned first would otherwise decide
                            // the file's type in the picker.
                            name,
                            kind: mediaKindOfName(name, fallbackKind),
                            source: 'imported',
                            url: `/comfyui/media?file=${encodeURIComponent(name)}&type=input`,
                            width: sizes[name]?.width,
                            height: sizes[name]?.height,
                        });
                    }
                }
                // generated: completed runs collected into the asset index (output dir)
                for (const asset of assets) {
                    for (const item of asset.media) {
                        if (item.filename === '' || seen.has(item.filename))
                            continue;
                        seen.add(item.filename);
                        files.push({
                            name: item.filename,
                            kind: item.kind === 'video' ? 'video' : item.kind === 'audio' ? 'audio' : 'image',
                            source: 'generated',
                            url: item.url,
                            ts: asset.ts,
                            workflowName: asset.workflowName,
                        });
                    }
                }
                // Every slot in order; `null` entries are empty slots the user added.
                const slotEntries = slots.map((slot) => {
                    if (slot === null)
                        return null;
                    const url = slot.source === 'generated'
                        ? generatedUrlOf(assets, slot.name) ?? `/comfyui/media?file=${encodeURIComponent(slot.name)}&type=output`
                        : `/comfyui/media?file=${encodeURIComponent(slot.name)}&type=input`;
                    return {
                        name: slot.name,
                        kind: slot.kind,
                        source: slot.source,
                        url,
                        width: sizes[slot.name]?.width,
                        height: sizes[slot.name]?.height,
                    };
                });
                // `current` stays in the payload as the first filled slot: it is the
                // primary source image, and older clients read only this field.
                const currentEntry = slotEntries.find((entry) => entry !== null) ?? null;
                sendJson(response, 200, {
                    ok: true,
                    current: currentEntry,
                    slots: slotEntries,
                    files,
                    // A missing node table only hides the input-directory half of the
                    // picker (loader COMBOs live in object_info). Say so instead of
                    // presenting an empty "imported" list as if the folder were empty.
                    ...(objectInfo === undefined
                        ? { degraded: true, warning: '读不到 ComfyUI 节点定义，input 目录里的素材暂时列不出来（服务器可能离线）' }
                        : {}),
                });
            }
            catch (error) {
                sendJson(response, 500, { error: errorMessage(error) });
            }
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/current-image',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'POST')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            const body = await readSameOriginPost(request, response);
            if (body === undefined)
                return;
            // Slot operations of the load area. `pick` (the default, and the body
            // shape older clients send) puts a file into a slot; the others manage
            // the slots themselves.
            const action = typeof body.action === 'string' ? body.action : 'pick';
            const slots = await runtime.loadSlots();
            const index = typeof body.index === 'number' && Number.isInteger(body.index) && body.index >= 0
                ? body.index
                : undefined;
            try {
                switch (action) {
                    case 'addSlot':
                        slots.push(null);
                        break;
                    case 'clear': {
                        // "清除素材": the slot stays, its file is dropped.
                        if (index === undefined || index >= slots.length) {
                            sendJson(response, 400, { error: 'index is required and must point at an existing slot' });
                            return;
                        }
                        slots[index] = null;
                        break;
                    }
                    case 'removeSlot': {
                        // "删除加载区": the slot itself goes away.
                        if (index === undefined || index >= slots.length) {
                            sendJson(response, 400, { error: 'index is required and must point at an existing slot' });
                            return;
                        }
                        slots.splice(index, 1);
                        break;
                    }
                    case 'pick': {
                        const name = typeof body.name === 'string' ? body.name : '';
                        if (name === '') {
                            sendJson(response, 400, { error: 'name is required' });
                            return;
                        }
                        const kind = body.kind === 'video' ? 'video' : body.kind === 'audio' ? 'audio' : 'image';
                        const source = body.source === 'generated' ? 'generated' : 'imported';
                        // No index: fill the first empty slot, or open a new one. This is
                        // what the picker sends when the user adds material to the load
                        // area without targeting a particular slot. Resolve and validate
                        // the target before copying anything, so a bad index cannot leave
                        // a file copied into ComfyUI with no slot to show for it.
                        const firstEmpty = slots.findIndex((slot) => slot === null);
                        const target = index ?? (firstEmpty === -1 ? slots.length : firstEmpty);
                        if (target > slots.length) {
                            sendJson(response, 400, { error: 'index is out of range' });
                            return;
                        }
                        if (source === 'generated') {
                            // Generated outputs live in ComfyUI's output dir; copy the
                            // selected one into the input dir (same name) so loader nodes
                            // can use it. A file whose asset record was evicted cannot be
                            // copied — reporting success anyway left the slot pointing at
                            // a name the server may not have, and the run then failed at
                            // execution time with "Invalid image file".
                            const assets = await runtime.listAssets();
                            const ref = findOutputRef(assets, name);
                            if (ref === undefined) {
                                sendJson(response, 404, {
                                    error: `找不到 ${name} 的产出记录（可能已被资产上限淘汰或历史已清空），请在作品库里重新生成或先从磁盘上传`,
                                });
                                return;
                            }
                            const client = runtime.createClient(await runtime.getApiKey());
                            const { bytes, contentType } = await client.fetchView(ref);
                            await client.uploadMedia(bytes, name, contentType);
                        }
                        slots[target] = { name, kind, source };
                        break;
                    }
                    default:
                        sendJson(response, 400, { error: `unknown action "${action}"` });
                        return;
                }
                await runtime.saveSlots(slots);
                sendJson(response, 200, { ok: true, slots: slots.length, loaded: slots.filter((slot) => slot !== null).length });
            }
            catch (error) {
                sendJson(response, 500, { error: errorMessage(error) });
            }
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/upload',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'POST')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            const contentType = request.headers['content-type'] ?? '';
            if (!contentType.startsWith('multipart/form-data')) {
                sendJson(response, 400, { error: 'multipart/form-data required' });
                return;
            }
            try {
                // Forward the multipart body verbatim (field "image" matches ComfyUI's
                // /upload/image contract); the browser never talks to ComfyUI directly.
                // The cap is the same one the media proxy enforces on the way back,
                // so a file that could never be displayed is refused while streaming
                // instead of after it has been buffered in the host's heap.
                const raw = await readRawBody(request, runtime.getConfig().maxMediaBytes);
                const client = runtime.createClient(await runtime.getApiKey());
                const result = await client.uploadFile(new Uint8Array(raw), contentType);
                sendJson(response, 200, { ok: true, name: result.name ?? '' });
            }
            catch (error) {
                sendJson(response, error?.code === 'E_TOO_LARGE' ? 413 : 502, { error: errorMessage(error) });
            }
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/media-size',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'POST')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            const body = await readSameOriginPost(request, response);
            if (body === undefined)
                return;
            const name = typeof body.name === 'string' && body.name !== '' ? body.name : '';
            const width = typeof body.width === 'number' && Number.isFinite(body.width) && body.width > 0 ? Math.round(body.width) : undefined;
            const height = typeof body.height === 'number' && Number.isFinite(body.height) && body.height > 0 ? Math.round(body.height) : undefined;
            if (name === '' || width === undefined || height === undefined) {
                sendJson(response, 400, { error: 'name, width and height are required' });
                return;
            }
            await runtime.saveMediaSize(name, { width, height });
            sendJson(response, 200, { ok: true });
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/media-lookup',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'POST')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            const body = await readSameOriginPost(request, response);
            if (body === undefined)
                return;
            const hash = typeof body.hash === 'string' && body.hash !== '' ? body.hash : '';
            if (hash === '') {
                sendJson(response, 400, { error: 'hash is required' });
                return;
            }
            const name = await runtime.lookupMediaHash(hash);
            if (name === undefined) {
                sendJson(response, 200, { ok: true, found: false });
            }
            else {
                sendJson(response, 200, { ok: true, found: true, name });
            }
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/media-hash',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'POST')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            const body = await readSameOriginPost(request, response);
            if (body === undefined)
                return;
            const hash = typeof body.hash === 'string' && body.hash !== '' ? body.hash : '';
            const name = typeof body.name === 'string' && body.name !== '' ? body.name : '';
            if (hash === '' || name === '') {
                sendJson(response, 400, { error: 'hash and name are required' });
                return;
            }
            await runtime.saveMediaHash(hash, name);
            sendJson(response, 200, { ok: true });
        }),
    }));
    // The skill-pack editor's whole surface: one GET for the listing (plus a
    // single file's text when `path` is given) and one action-style POST for
    // every mutation. Paths from the browser are untrusted and re-validated
    // inside the pack store, which is also where the containment check lives.
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/workflows/skill',
        handler: withHint(async (request, response) => {
            if (methodIs(request, 'GET')) {
                const url = new URL(request.url ?? '/', 'http://localhost');
                const id = url.searchParams.get('id') ?? '';
                if (id === '') {
                    sendJson(response, 400, { error: 'id is required' });
                    return;
                }
                const workflow = await runtime.getWorkflow(id);
                if (workflow === undefined) {
                    sendJson(response, 404, { error: `workflow "${id}" not found` });
                    return;
                }
                const path = url.searchParams.get('path');
                if (path !== null && path !== '') {
                    const file = await runtime.skillPacks.readFile(id, path);
                    if (!file.ok) {
                        sendJson(response, 200, { ok: false, error: file.error });
                        return;
                    }
                    // SKILL.md's frontmatter stays a host-side concern: the panel edits a
                    // summary field and a body, never the raw `---` block.
                    if (path === SKILL_MAIN) {
                        const split = splitFrontmatter(file.value);
                        sendJson(response, 200, { ok: true, path, content: file.value, summary: split.summary, body: split.body });
                        return;
                    }
                    sendJson(response, 200, { ok: true, path, content: file.value });
                    return;
                }
                const pack = await runtime.skillPacks.info(id);
                sendJson(response, 200, {
                    ok: true,
                    enabled: pack !== undefined,
                    root: runtime.skillPacks.root,
                    // Suggested directory names, defined once on the host so the panel
                    // dropdown and the agent-facing tool offer the same list.
                    presetDirs: SKILL_PRESET_DIRS,
                    pack: pack ?? null,
                });
                return;
            }
            if (!methodIs(request, 'POST')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            const body = await readSameOriginPost(request, response);
            if (body === undefined)
                return;
            const id = typeof body.id === 'string' ? body.id : '';
            if (id === '') {
                sendJson(response, 400, { error: 'id is required' });
                return;
            }
            const action = typeof body.action === 'string' ? body.action : '';
            const path = typeof body.path === 'string' ? body.path : '';
            const content = typeof body.content === 'string' ? body.content : '';
            try {
                switch (action) {
                    case 'enable': {
                        const result = await runtime.skillPacks.enable(id);
                        sendJson(response, 200, result.ok ? { ok: true, enabled: true, pack: result.value } : { ok: false, error: result.error });
                        return;
                    }
                    case 'disable': {
                        const result = await runtime.skillPacks.disable(id);
                        sendJson(response, 200, result.ok ? { ok: true, enabled: false, pack: null } : { ok: false, error: result.error });
                        return;
                    }
                    case 'destroy': {
                        const result = await runtime.skillPacks.destroy(id);
                        sendJson(response, 200, result.ok ? { ok: true, enabled: false, pack: null } : { ok: false, error: result.error });
                        return;
                    }
                    case 'require': {
                        const result = await runtime.skillPacks.setRequired(id, body.required === true);
                        sendJson(response, 200, result.ok ? { ok: true, enabled: true, pack: result.value } : { ok: false, error: result.error });
                        return;
                    }
                    case 'mkdir': {
                        const name = typeof body.name === 'string' ? body.name : '';
                        const result = await runtime.skillPacks.makeDir(id, name);
                        sendJson(response, 200, result.ok ? { ok: true, enabled: true, pack: result.value } : { ok: false, error: result.error });
                        return;
                    }
                    case 'write': {
                        const text = path === SKILL_MAIN && typeof body.summary === 'string'
                            ? joinFrontmatter(body.summary, content)
                            : content;
                        const result = await runtime.skillPacks.writeFile(id, path, text);
                        sendJson(response, 200, result.ok ? { ok: true, enabled: true, pack: result.value } : { ok: false, error: result.error });
                        return;
                    }
                    case 'rename': {
                        const to = typeof body.to === 'string' ? body.to : '';
                        const result = await runtime.skillPacks.renameFile(id, path, to);
                        sendJson(response, 200, result.ok ? { ok: true, enabled: true, pack: result.value } : { ok: false, error: result.error });
                        return;
                    }
                    case 'delete': {
                        const result = await runtime.skillPacks.deleteFile(id, path);
                        sendJson(response, 200, result.ok ? { ok: true, enabled: true, pack: result.value } : { ok: false, error: result.error });
                        return;
                    }
                    default:
                        sendJson(response, 400, { error: `unknown action: ${action}` });
                }
            }
            catch (error) {
                sendJson(response, 200, { ok: false, error: errorMessage(error) });
            }
        }),
    }));
    // Importing a file into a pack: the raw bytes ride the request body with the
    // name in the query, so images and scripts arrive byte-exact without a
    // multipart parser. The destination bucket comes from the extension unless
    // the panel names one; the caps live in the pack store, not here.
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/workflows/skill/import',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'POST')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            if (!sameOrigin(request)) {
                sendJson(response, 403, { error: 'forbidden: same-origin requests only' });
                return;
            }
            const url = new URL(request.url ?? '/', 'http://localhost');
            const id = url.searchParams.get('id') ?? '';
            const name = url.searchParams.get('name') ?? '';
            const bucket = url.searchParams.get('bucket') ?? '';
            if (id === '' || name === '') {
                sendJson(response, 400, { error: 'id and name are required' });
                return;
            }
            try {
                // Enforce the cap while streaming: readRawBody destroys the request
                // and throws E_TOO_LARGE as soon as the budget is exceeded, so an
                // oversized upload never buffers in the host heap.
                let raw;
                try {
                    raw = await readRawBody(request, MAX_ASSET_BYTES);
                }
                catch (error) {
                    if (error?.code === 'E_TOO_LARGE') {
                        sendJson(response, 413, { ok: false, error: `单个文件不能超过 ${Math.floor(MAX_ASSET_BYTES / 1024 / 1024)} MB` });
                        return;
                    }
                    throw error;
                }
                if (raw.length === 0) {
                    sendJson(response, 200, { ok: false, error: '文件为空' });
                    return;
                }
                const result = await runtime.skillPacks.importFile(id, name, raw, bucket);
                sendJson(response, 200, result.ok
                    ? { ok: true, enabled: true, path: result.value.path, pack: result.value.pack }
                    : { ok: false, error: result.error });
            }
            catch (error) {
                sendJson(response, 200, { ok: false, error: errorMessage(error) });
            }
        }),
    }));
    // Opens the pack directory in the desktop file manager. This is the one
    // route that launches a local process, so it stays deliberately narrow: the
    // directory comes from the pack store (never from the request), the opener is
    // spawned with an argument array rather than a shell string, and the request
    // must be same-origin. It acts on the machine running DSH, which is not the
    // user's machine when the panel is open from another host — the panel says so
    // and shows the path either way.
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/workflows/skill/reveal',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'POST')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            const body = await readSameOriginPost(request, response);
            if (body === undefined)
                return;
            const id = typeof body.id === 'string' ? body.id : '';
            if (id === '') {
                sendJson(response, 400, { error: 'id is required' });
                return;
            }
            const pack = await runtime.skillPacks.info(id);
            if (pack === undefined) {
                sendJson(response, 200, { ok: false, error: '该工作流没有技能包' });
                return;
            }
            const opener = process.platform === 'win32'
                ? 'explorer.exe'
                : process.platform === 'darwin' ? 'open' : 'xdg-open';
            try {
                // Detached and unref'd: the file manager outlives this request, and
                // explorer.exe reports a non-zero exit code even when it succeeded, so
                // the exit status is deliberately not awaited.
                const child = spawn(opener, [pack.dir], { detached: true, stdio: 'ignore' });
                child.on('error', () => { });
                child.unref();
                sendJson(response, 200, { ok: true, dir: pack.dir });
            }
            catch (error) {
                sendJson(response, 200, { ok: false, error: errorMessage(error), dir: pack.dir });
            }
        }),
    }));
    // Serves one pack file verbatim so the panel can preview an imported image.
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/workflows/skill/raw',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'GET') && !methodIs(request, 'HEAD')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            const url = new URL(request.url ?? '/', 'http://localhost');
            const id = url.searchParams.get('id') ?? '';
            const path = url.searchParams.get('path') ?? '';
            if (id === '' || path === '') {
                sendJson(response, 400, { error: 'id and path are required' });
                return;
            }
            const file = await runtime.skillPacks.readRaw(id, path);
            if (!file.ok) {
                sendJson(response, 404, { error: file.error });
                return;
            }
            response.writeHead(200, {
                'content-type': file.value.contentType,
                'content-length': String(file.value.bytes.length),
                'cache-control': 'no-store',
                // Pack files are user content served from the app origin; never let a
                // browser sniff one into something executable.
                'x-content-type-options': 'nosniff',
                'content-disposition': 'inline',
            });
            if (methodIs(request, 'HEAD'))
                response.end();
            else
                response.end(file.value.bytes);
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/workflows/delete',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'POST')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            const body = await readSameOriginPost(request, response);
            if (body === undefined)
                return;
            const id = typeof body.id === 'string' ? body.id : '';
            if (id === '') {
                sendJson(response, 400, { error: 'id is required' });
                return;
            }
            // A workflow with a skill pack takes its documentation with it only when
            // the user says so: the panel asks before deleting, and an unanswered
            // delete leaves the directory behind rather than silently discarding
            // hand-written notes.
            if (body.deleteSkill === true)
                await runtime.skillPacks.destroy(id).catch(() => undefined);
            await runtime.deleteWorkflow(id);
            sendJson(response, 200, { ok: true });
        }),
    }));
    // ── Workflow preset transfer (export / import) ──────────────────────────
    // Export bundles selected library workflows (API format) with their
    // parameters and skill packs into one .zip download; import parses an
    // uploaded package and then writes the selection back as NEW workflows.
    // The packaging, validation and pack writes live in transfer.ts — these
    // routes only shape HTTP (same-origin, body cap, content types).
    //
    // The export body comes in two shapes on purpose: JSON `{ ids }` from a
    // fetch caller, and an urlencoded form (`ids` repeated) from the panel's
    // hidden-form submit — the panel downloads natively so the browser, not
    // JS blob plumbing, owns the whole transfer.
    //
    // The native form download means the panel never sees the response body,
    // so the facts of the last package ride back through `export/last`: the
    // panel reads it right after submitting and reports what was ACTUALLY
    // packaged, not what the checkboxes believed.
    let lastExport = null;
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/workflows/export/last',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'GET')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            sendJson(response, 200, { last: lastExport });
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/workflows/export',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'POST')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            let ids;
            const contentType = String(request.headers['content-type'] ?? '');
            if (contentType.includes('application/x-www-form-urlencoded')) {
                if (!sameOrigin(request)) {
                    sendJson(response, 403, { error: 'forbidden: same-origin requests only' });
                    return;
                }
                // The hidden-form export only carries a handful of ids; cap the
                // body while streaming so a huge urlencoded POST cannot exhaust memory.
                let raw;
                try {
                    raw = await readRawBody(request, MAX_EXPORT_FORM_BYTES);
                }
                catch (error) {
                    sendJson(response, error?.code === 'E_TOO_LARGE' ? 413 : 400, { error: errorMessage(error) });
                    return;
                }
                ids = [...new URLSearchParams(raw.toString('utf8')).getAll('ids')];
            }
            else {
                const body = await readSameOriginPost(request, response);
                if (body === undefined)
                    return;
                ids = body.ids;
            }
            const result = await buildExportPackage(runtime, ids);
            if (!result.ok) {
                sendJson(response, 400, { error: result.error });
                return;
            }
            // Audit trail on purpose: download managers dedupe by URL, so "which
            // file is which" became a live user question — the log answers it with
            // the exact packaged set per request, and the receipt the panel shows
            // carries the file name + size so a stale download can't masquerade as
            // this export.
            lastExport = { at: new Date().toISOString(), count: result.count, names: result.names, warnings: result.warnings, filename: result.filename, size: result.bytes.length };
            ctx.logger.info(`comfyui: 导出 ${result.count} 个工作流 → ${result.filename}（${result.names.join('、')}）${result.warnings.length > 0 ? ` 警告：${result.warnings.join('；')}` : ''}`);
            response.writeHead(200, {
                'content-type': 'application/zip',
                'content-length': String(result.bytes.length),
                'cache-control': 'no-store',
                // ASCII file name on purpose: it rides a Content-Disposition header
                // without RFC 5987 encoding and stays readable on every OS.
                'content-disposition': `attachment; filename="${result.filename}"`,
            });
            response.end(result.bytes);
        }),
    }));
    // Native GET download: the file name rides IN the URL path. A download
    // manager that derives the saved name from the URL, or re-fetches the URL
    // itself, still lands on the correct name — and because the export is a
    // pure read, on the genuine bytes for exactly these ids. This is the
    // antidote to the intercepted-POST downloads that kept saving stale or
    // renamed files on one setup (skills "sometimes missing" was those files).
    // Exact routes above win for `/export` and `/export/last`; this prefix only
    // sees `/export/<filename>`.
    disposers.push(register({
        kind: 'prefix',
        path: '/comfyui/workflows/export',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'GET')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            const url = new URL(request.url ?? '/', 'http://localhost');
            const filename = decodeURIComponent(url.pathname.slice('/comfyui/workflows/export/'.length));
            // The name is client-supplied but strictly patterned: it only ever
            // feeds a header value and the receipt, never a filesystem path.
            if (!/^dsh-comfyui-presets-[0-9A-Za-z-]+\.zip$/.test(filename)) {
                sendJson(response, 400, { error: 'bad export file name' });
                return;
            }
            const result = await buildExportPackage(runtime, url.searchParams.getAll('ids'));
            if (!result.ok) {
                sendJson(response, 400, { error: result.error });
                return;
            }
            lastExport = { at: new Date().toISOString(), count: result.count, names: result.names, warnings: result.warnings, filename, size: result.bytes.length };
            ctx.logger.info(`comfyui: 导出 ${result.count} 个工作流 → ${filename}（${result.names.join('、')}）${result.warnings.length > 0 ? ` 警告：${result.warnings.join('；')}` : ''}`);
            response.writeHead(200, {
                'content-type': 'application/zip',
                'content-length': String(result.bytes.length),
                'cache-control': 'no-store',
                'content-disposition': `attachment; filename="${filename}"`,
            });
            response.end(result.bytes);
        }),
    }));
    // Import is two-phase with zero server-side staging: analyze parses the
    // uploaded bytes and lists what the package offers; apply re-reads the
    // same bytes the client still holds and writes the selection. Selection
    // travels by manifest index (stable, because the same bytes are parsed
    // again), which avoids URL-encoding arbitrary package ids.
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/workflows/import/analyze',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'POST')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            if (!sameOrigin(request)) {
                sendJson(response, 403, { error: 'forbidden: same-origin requests only' });
                return;
            }
            const importLimitMessage = `预设包不能超过 ${Math.floor(MAX_IMPORT_BYTES / 1024 / 1024)} MB`;
            const raw = await readLimitedRawBody(request, response, MAX_IMPORT_BYTES, importLimitMessage);
            if (raw === undefined)
                return;
            const result = analyzeImportPackage(raw);
            if (!result.ok) {
                sendJson(response, 400, { error: result.error });
                return;
            }
            sendJson(response, 200, result);
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/workflows/import/apply',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'POST')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            if (!sameOrigin(request)) {
                sendJson(response, 403, { error: 'forbidden: same-origin requests only' });
                return;
            }
            const url = new URL(request.url ?? '/', 'http://localhost');
            const selected = (url.searchParams.get('select') ?? '')
                .split(',')
                .map((part) => Number.parseInt(part, 10))
                .filter((index) => Number.isInteger(index) && index >= 0);
            const raw = await readLimitedRawBody(request, response, MAX_IMPORT_BYTES, `预设包不能超过 ${Math.floor(MAX_IMPORT_BYTES / 1024 / 1024)} MB`);
            if (raw === undefined)
                return;
            try {
                const result = await applyImportPackage(runtime, raw, selected);
                if (!result.ok) {
                    sendJson(response, 400, { error: result.error });
                    return;
                }
                sendJson(response, 200, result);
            }
            catch (error) {
                sendJson(response, 500, { error: errorMessage(error) });
            }
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/workflows/run',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'POST')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            const body = await readSameOriginPost(request, response);
            if (body === undefined)
                return;
            const id = typeof body.id === 'string' ? body.id : '';
            if (id === '') {
                sendJson(response, 400, { error: 'id is required' });
                return;
            }
            const saved = await runtime.getWorkflow(id);
            if (saved === undefined) {
                sendJson(response, 404, { error: `workflow "${id}" not found` });
                return;
            }
            try {
                const values = typeof body.parameters === 'object' && body.parameters !== null
                    ? body.parameters
                    : {};
                const promptId = await runtime.queue(saved.workflow, {
                    workflowName: saved.name,
                    workflowId: saved.id,
                    source: 'panel',
                    parameters: saved.parameters,
                    values,
                });
                sendJson(response, 200, { ok: true, promptId, workflowName: saved.name });
            }
            catch (error) {
                sendJson(response, 502, { error: errorMessage(error) });
            }
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/comfy-workflows',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'GET')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            const url = new URL(request.url ?? '/', 'http://localhost');
            const file = url.searchParams.get('file');
            if (file !== null) {
                try {
                    const workflow = await runtime.getComfyWorkflow(file);
                    sendJson(response, 200, { ok: true, file, workflow });
                }
                catch (error) {
                    sendJson(response, 200, { ok: false, error: errorMessage(error) });
                }
                return;
            }
            try {
                const workflows = await runtime.listComfyWorkflows();
                sendJson(response, 200, { ok: true, workflows });
            }
            catch (error) {
                sendJson(response, 200, { ok: false, error: errorMessage(error) });
            }
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/comfy-workflows/analyze',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'GET')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            const url = new URL(request.url ?? '/', 'http://localhost');
            const file = url.searchParams.get('file');
            if (file === null || file === '') {
                sendJson(response, 400, { error: 'file is required' });
                return;
            }
            try {
                const analysis = await runtime.analyzeComfyWorkflow(file);
                sendJson(response, 200, { ok: true, file, analysis });
            }
            catch (error) {
                sendJson(response, 200, { ok: false, error: errorMessage(error) });
            }
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/comfy-workflows/extract',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'POST')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            const body = await readSameOriginPost(request, response);
            if (body === undefined)
                return;
            const file = typeof body.file === 'string' ? body.file : '';
            const mode = body.mode === 'all' || body.mode === 'split' || body.mode === 'main' ? body.mode : undefined;
            if (file === '' || mode === undefined) {
                sendJson(response, 400, { error: 'file and mode (all|split|main) are required' });
                return;
            }
            try {
                const result = await runtime.extractComfyWorkflow({ file, mode });
                if (!result.ok) {
                    sendJson(response, 422, { error: result.error });
                    return;
                }
                sendJson(response, 200, { ok: true, saved: result.saved, analysis: result.analysis, warnings: result.warnings });
            }
            catch (error) {
                // Without this the rejection escapes to the host, which answers with a bare
                // 400 and no reason (ComfyUI offline, stale file name, ...).
                sendJson(response, 502, { error: errorMessage(error) });
            }
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/assets',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'GET')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            // Sweep completed tracked runs into the index before listing, so the
            // panel sees results as soon as the next poll lands.
            await runtime.sweep();
            sendJson(response, 200, { ok: true, assets: healAssetUrls(await runtime.listAssets()) });
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/assets/delete',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'POST')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            const body = await readSameOriginPost(request, response);
            if (body === undefined)
                return;
            const promptId = typeof body.promptId === 'string' ? body.promptId : '';
            if (promptId === '') {
                sendJson(response, 400, { error: 'promptId is required' });
                return;
            }
            try {
                // Resolve the output directory from the index *before* the record is
                // removed: the path hint may live on the very record being deleted.
                const config = runtime.getConfig();
                const outputDirs = resolveOutputDirs(config.outputDir, config.comfyuiDirs);
                const removed = await runtime.deleteAsset(promptId);
                if (removed === undefined) {
                    sendJson(response, 404, { error: `asset ${promptId} not found` });
                    return;
                }
                let deleted = 0;
                let missing = 0;
                let skipped = 0;
                const failures = [];
                if (outputDirs.length > 0) {
                    for (const item of removed.media) {
                        try {
                            const result = await deleteOutputFile(outputDirs, { filename: item.filename, subfolder: item.subfolder, type: item.type });
                            if (result === 'deleted')
                                deleted += 1;
                            else if (result === 'missing')
                                missing += 1;
                            else
                                skipped += 1;
                        }
                        catch (error) {
                            // The record is already gone; report which files survived it.
                            failures.push(`${item.filename}: ${errorMessage(error)}`);
                        }
                    }
                }
                else {
                    skipped = removed.media.length;
                }
                sendJson(response, 200, {
                    ok: true,
                    promptId,
                    files: removed.media.length,
                    deleted,
                    missing,
                    skipped,
                    outputDir: outputDirs[0] ?? null,
                    outputDirs,
                    failures,
                });
            }
            catch (error) {
                sendJson(response, 500, { error: errorMessage(error) });
            }
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/live',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'GET')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            try {
                // Answer purely from the WebSocket feed and the run list: this is
                // the endpoint the panel polls ~once a second, so it must never
                // wait on ComfyUI itself.
                sendJson(response, 200, { ok: true, ...runtime.liveSnapshot() });
            }
            catch (error) {
                sendJson(response, 200, { ok: false, error: errorMessage(error) });
            }
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/queue',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'GET')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            try {
                const client = runtime.createClient(await runtime.getApiKey());
                const queue = await client.getQueue();
                const tracked = runtime.trackedRuns();
                const trackedBy = new Map(tracked.map((run) => [run.promptId, run]));
                const mapEntry = (entry) => {
                    const ours = trackedBy.get(entry.prompt_id);
                    const progress = runtime.queueProgress(entry.prompt_id);
                    return {
                        promptId: entry.prompt_id,
                        ours: ours !== undefined,
                        workflowName: ours?.workflowName ?? null,
                        progress: progress !== undefined ? { value: progress.value, max: progress.max } : null,
                    };
                };
                sendJson(response, 200, {
                    ok: true,
                    running: (queue.queue_running ?? []).map(mapEntry),
                    pending: (queue.queue_pending ?? []).map(mapEntry),
                    tracked: tracked.slice(0, 20),
                });
            }
            catch (error) {
                sendJson(response, 200, { ok: false, error: errorMessage(error) });
            }
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/jobs',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'GET')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            const url = new URL(request.url ?? '/', 'http://localhost');
            const statusParam = url.searchParams.get('status') ?? 'all';
            const statuses = statusParam === 'all' || statusParam === ''
                ? undefined
                : statusParam.split(',').filter((s) => s === 'pending' || s === 'in_progress' || s === 'completed' || s === 'failed' || s === 'cancelled');
            // `searchParams.get` returns null for an absent key and '' for `?limit=`;
            // `Number('')` is 0, so the old check turned "no limit given" into
            // limit=0 and ComfyUI rejected the whole request (the caller only saw
            // `ok:false` with an upstream HTTP error).
            const parseCount = (raw, fallback) => {
                if (raw === null || raw.trim() === '')
                    return fallback;
                const n = Number(raw);
                return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
            };
            try {
                const client = runtime.createClient(await runtime.getApiKey());
                const tracked = runtime.trackedRuns();
                const trackedBy = new Map(tracked.map((run) => [run.promptId, run]));
                // Fallback names from the asset index: survives web-server restarts,
                // which clear the in-memory tracked runs. Read from the store's
                // in-memory mirror — this endpoint is polled every few seconds and
                // used to re-parse the whole assets document each time.
                const assetNameByPrompt = await runtime.assetNameMap();
                const result = await client.getJobs({
                    status: statuses,
                    limit: parseCount(url.searchParams.get('limit'), 100),
                    offset: parseCount(url.searchParams.get('offset'), 0),
                    sortBy: 'created_at',
                    sortOrder: 'desc',
                });
                const jobs = result.jobs.map((job) => {
                    const ours = trackedBy.get(job.id);
                    const live = runtime.queueLive(job.id);
                    return {
                        id: job.id,
                        status: job.status,
                        createTime: job.create_time,
                        executionStartTime: job.execution_start_time ?? null,
                        executionEndTime: job.execution_end_time ?? null,
                        executionError: job.execution_error ?? null,
                        outputsCount: job.outputs_count,
                        previewOutput: previewThumb(job.preview_output ?? null),
                        workflowId: job.workflow_id ?? null,
                        workflowName: ours?.workflowName ?? assetNameByPrompt.get(job.id) ?? null,
                        ours: ours !== undefined,
                        progress: live !== null && live.value !== null ? { value: live.value, max: live.max } : null,
                        live,
                    };
                });
                sendJson(response, 200, {
                    ok: true,
                    jobs,
                    total: result.pagination?.total ?? jobs.length,
                    hasMore: result.pagination?.has_more ?? false,
                });
            }
            catch (error) {
                sendJson(response, 200, { ok: false, error: errorMessage(error) });
            }
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/jobs/media',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'GET')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            const url = new URL(request.url ?? '/', 'http://localhost');
            const promptId = url.searchParams.get('promptId') ?? '';
            if (promptId === '') {
                sendJson(response, 400, { error: 'promptId is required' });
                return;
            }
            try {
                const client = runtime.createClient(await runtime.getApiKey());
                const entry = await client.getHistory(promptId);
                if (entry === undefined) {
                    // No history entry: still waiting in ComfyUI's queue, or evicted.
                    // Tell the two apart so the background card keeps polling a long
                    // queue instead of timing it out as "gone".
                    const queue = await client.getQueue();
                    const waiting = [...queue.queue_running, ...queue.queue_pending].some((item) => item.prompt_id === promptId);
                    sendJson(response, 200, { ok: true, status: waiting ? 'queued' : 'unknown' });
                    return;
                }
                const statusStr = entry.status?.status_str;
                if (statusStr === 'error') {
                    sendJson(response, 200, { ok: true, status: 'failed', error: historyErrorMessage(promptId, entry) });
                    return;
                }
                if (statusStr !== 'success' && entry.status?.completed !== true) {
                    sendJson(response, 200, { ok: true, status: 'running' });
                    return;
                }
                const config = runtime.getConfig();
                const media = collectMedia({ promptId, entry, maxItems: config.maxMediaItems, proxyBase: runtime.proxyBase() });
                sendJson(response, 200, { ok: true, status: 'completed', media });
            }
            catch (error) {
                sendJson(response, 200, { ok: false, error: errorMessage(error) });
            }
        }),
    }));
    disposers.push(register({
        kind: 'exact',
        path: '/comfyui/jobs/actions',
        handler: withHint(async (request, response) => {
            if (!methodIs(request, 'POST')) {
                sendJson(response, 405, { error: 'method not allowed' });
                return;
            }
            const body = await readSameOriginPost(request, response);
            if (body === undefined)
                return;
            const ids = Array.isArray(body.ids) ? body.ids.filter((id) => typeof id === 'string') : [];
            try {
                const client = runtime.createClient(await runtime.getApiKey());
                switch (body.action) {
                    case 'delete':
                        await client.deleteQueueItems(ids);
                        break;
                    case 'clear':
                        await client.clearQueue();
                        break;
                    case 'interrupt': {
                        const promptId = typeof body.promptId === 'string' && body.promptId !== '' ? body.promptId : undefined;
                        // Prompt-scoped: dequeue while pending, interrupt only while it
                        // is the running prompt. A bare /interrupt is global — older
                        // ComfyUI versions ignore the prompt_id body and would stop
                        // whatever is running, i.e. someone else's job.
                        if (promptId !== undefined)
                            await client.cancelPrompt(promptId);
                        else
                            await client.interruptPrompt();
                        break;
                    }
                    case 'cancel':
                        if (typeof body.jobId !== 'string') {
                            sendJson(response, 400, { error: 'jobId is required for cancel' });
                            return;
                        }
                        await client.cancelJob(body.jobId);
                        break;
                    case 'cancelBatch':
                        await client.cancelJobs(ids);
                        break;
                    case 'clearHistory':
                        await client.clearHistory();
                        break;
                    case 'deleteHistory':
                        await client.deleteHistory(ids);
                        break;
                    case 'free':
                        await client.freeMemory({ unloadModels: body.unloadModels === true, freeMemory: body.freeMemory === true });
                        break;
                    case 'rerun': {
                        if (typeof body.jobId !== 'string') {
                            sendJson(response, 400, { error: 'jobId is required for rerun' });
                            return;
                        }
                        const entry = await client.getHistory(body.jobId);
                        const prompt = entry?.prompt;
                        if (prompt === undefined) {
                            sendJson(response, 404, { error: 'job has no stored workflow to rerun (history may be evicted)' });
                            return;
                        }
                        await runtime.queue(prompt, { workflowName: null, source: 'rerun' });
                        break;
                    }
                    default:
                        sendJson(response, 400, { error: `unknown action: ${String(body.action)}` });
                        return;
                }
                sendJson(response, 200, { ok: true });
            }
            catch (error) {
                sendJson(response, 200, { ok: false, error: errorMessage(error) });
            }
        }),
    }));
    return () => {
        for (const dispose of disposers)
            dispose();
    };
}
