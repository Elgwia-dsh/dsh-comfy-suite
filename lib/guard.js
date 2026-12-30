/**
 * 内存守护 + 端点发布（2026-12-14）。
 *
 * 为什么在插件里，而不是在 MCP 或某个脚本里：
 *
 *   1. **它必须跟着「生成」走，不能跟着「某个客户端」走。** 面板点的、Agent 调的、
 *      MCP 里发的，最终都进同一个 ComfyUI 队列。只有插件能同时看到队列、进度与
 *      本机内存；装在客户端进程里，客户端一关守护就没了，而 ComfyUI 还在跑。
 *   2. **它是唯一知道 ComfyUI 真实地址的地方。** 换端口（2026-11-22 的 8188 → 18088）
 *      时改的是 profile patch，外部进程无从得知。这里把生效端点写进 endpoint.json，
 *      MCP / 脚本读那个文件即可，不再各自硬编码。
 *   3. **砍任务这件事必须有唯一的主人。** 两个守护同时看，会互相抢着 interrupt
 *      甚至互相重启 ComfyUI；那比不守护更糟。
 *
 * 边界（都是刻意的）：
 *   · 只 interrupt，**绝不重启 ComfyUI，也绝不重跑任何任务**（中止就是中止）。
 *   · **不按显存砍任务。** 生成中 vram_free 掉到几百 MB 是正常的（ComfyUI 本来就会吃满）；
 *     按显存砍会把每一条视频都砍掉。真正让 Windows 卡死/黑屏的是**系统内存**，所以只按它判。
 *   · 机器空闲时就低的机器（本机 16 GB，空闲可用常在 1–2 GB）不能被误砍：
 *     软水位要求「相比任务开始时也确实掉下去了」，硬水位（默认 0.6 GB）才无条件砍。
 *   · 熔断：10 分钟内砍了 3 次就停手 30 分钟并记账 —— 那通常说明水位配错了，
 *     继续砍只会把用户的任务全毁掉。
 */
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { freemem, totalmem } from 'node:os';

/** Tuning file, next to boot.log. Created with defaults on first run. */
export const GUARD_FILE = 'guard.json';
/** Machine-readable live endpoint + guard state, for the MCP and scripts. */
export const ENDPOINT_FILE = 'endpoint.json';
/** Human/agent-readable event log (start, interrupt, offline, breaker). */
export const GUARD_LOG = 'guard.log';

const GB = 1024 ** 3;

export const DEFAULT_GUARD = {
    /** Master switch. `false` leaves the endpoint publication running (it is not a guard action). */
    enabled: true,
    /** Sampling period while ComfyUI is up. */
    pollMs: 5000,
    /** Below this much free system RAM a *running* job is a candidate — only if it also dropped. */
    softFloorGb: 1.2,
    /** Below this, interrupt regardless of where the job started. */
    hardFloorGb: 0.6,
    /** How much free RAM must have been consumed since the job started for the soft floor to fire. */
    dropMb: 400,
    /** Same prompt is not interrupted twice inside this window. */
    cooldownMs: 120000,
    /** Circuit breaker: this many interrupts inside the window pauses guarding. */
    maxInterrupts: 3,
    breakerWindowMs: 10 * 60000,
    /** How long the breaker stays open before one more try. */
    breakerPauseMs: 30 * 60000,
};

function numberOr(value, fallback, min, max) {
    const number = typeof value === 'string' ? Number(value) : value;
    if (typeof number !== 'number' || !Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, number));
}

/** Clamp a user-supplied tuning file into a config we are willing to run. */
export function resolveGuardConfig(raw) {
    const source = raw !== null && typeof raw === 'object' ? raw : {};
    return {
        enabled: source.enabled !== false,
        pollMs: numberOr(source.pollMs, DEFAULT_GUARD.pollMs, 1000, 60000),
        softFloorGb: numberOr(source.softFloorGb, DEFAULT_GUARD.softFloorGb, 0.2, 64),
        hardFloorGb: numberOr(source.hardFloorGb, DEFAULT_GUARD.hardFloorGb, 0.1, 64),
        dropMb: numberOr(source.dropMb, DEFAULT_GUARD.dropMb, 0, 64 * 1024),
        cooldownMs: numberOr(source.cooldownMs, DEFAULT_GUARD.cooldownMs, 0, 3600000),
        maxInterrupts: numberOr(source.maxInterrupts, DEFAULT_GUARD.maxInterrupts, 1, 100),
        breakerWindowMs: numberOr(source.breakerWindowMs, DEFAULT_GUARD.breakerWindowMs, 60000, 86400000),
        breakerPauseMs: numberOr(source.breakerPauseMs, DEFAULT_GUARD.breakerPauseMs, 60000, 86400000),
    };
}

/**
 * The whole decision, pure and testable: everything that needs a clock or the
 * machine is passed in.
 *
 * @param state.freeBytes - free system RAM right now
 * @param state.jobFreeBytes - free RAM when this job was first seen
 * @param state.cooldownActive - this prompt was already interrupted recently
 * @param state.paused - the circuit breaker is open
 */
export function decideGuard(state, config) {
    if (config.enabled !== true) return { action: 'none', reason: 'disabled' };
    if (state.running <= 0) return { action: 'none', reason: 'idle' };
    if (state.paused === true) return { action: 'none', reason: 'breaker-open' };
    // One prompt is never interrupted twice inside the cooldown — including at the
    // hard floor: a re-send every 5 s only floods the log, and the breaker below
    // already bounds how many different jobs may die in one window.
    if (state.cooldownActive === true) return { action: 'none', reason: 'cooldown' };
    const freeGb = state.freeBytes / GB;
    if (freeGb < config.hardFloorGb) {
        return {
            action: 'interrupt',
            reason: `free ${freeGb.toFixed(2)}GB < hard floor ${config.hardFloorGb}GB`,
        };
    }
    if (freeGb >= config.softFloorGb) return { action: 'none', reason: 'above-floor' };
    const droppedMb = (state.jobFreeBytes - state.freeBytes) / (1024 * 1024);
    if (droppedMb < config.dropMb) {
        return {
            action: 'none',
            reason: `low but stable (free ${freeGb.toFixed(2)}GB, dropped ${Math.round(droppedMb)}MB < ${config.dropMb}MB)`,
        };
    }
    return {
        action: 'interrupt',
        reason: `free ${freeGb.toFixed(2)}GB < soft floor ${config.softFloorGb}GB and dropped ${Math.round(droppedMb)}MB since start`,
    };
}

/** Append one line to the guard log, rotating at 128 KB. Never throws. */
async function appendLog(dir, line) {
    const path = join(dir, GUARD_LOG);
    const entry = `${new Date().toISOString()} ${line}\n`;
    try {
        await mkdir(dir, { recursive: true });
        await writeFile(path, entry, { flag: 'a' });
        const text = await readFile(path, 'utf8');
        if (text.length > 128 * 1024) {
            const kept = text.split('\n').filter(Boolean).slice(-200).join('\n');
            await writeFile(path, `${kept}\n`);
        }
    }
    catch {
        // A guard that breaks the host while logging would be a net negative.
    }
}

async function writeJsonAtomic(path, value) {
    const temp = `${path}.tmp-${process.pid}`;
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await rename(temp, path);
}

/** The guard itself: one timer, one job at a time (ComfyUI runs one prompt). */
export class MemoryGuard {
    /**
     * @param options.baseUrl - the endpoint actually in use (after the port plan)
     * @param options.dir - plugin data dir (boot.log lives here)
     * @param options.config - tuning overrides (from guard.json)
     * @param options.log - a noteBoot-style sink
     */
    constructor(options) {
        // 端点可以是函数：设置页改了 baseUrl、或端口体检换了端口时，下一拍就跟上，
        // 不必等插件重启。
        this.baseUrlOf = typeof options.baseUrl === 'function' ? options.baseUrl : () => options.baseUrl;
        this.dir = options.dir;
        this.config = resolveGuardConfig(options.config);
        this.log = typeof options.log === 'function' ? options.log : () => { };
        this.timer = null;
        this.ticking = false;
        this.job = null;
        this.lastInterrupt = new Map();
        /** 每次砍的记录；熔断按**不同 prompt** 计数，一条顽固任务不该把熔断顶开。 */
        this.interruptLog = [];
        this.pausedUntil = 0;
        this.online = null;
        this.lastPublishAt = 0;
        /** Set by stop(); start() checks it after every await so an unload
         * during startup cannot leave a polling interval behind. */
        this.stopped = false;
        this.stats = {
            ticks: 0,
            interrupts: 0,
            lastReason: '',
            lastInterruptAt: null,
            lastInterruptPrompt: null,
        };
    }

    async start() {
        if (this.stopped) return;
        try {
            await mkdir(this.dir, { recursive: true });
            if (this.stopped) return;
            const file = join(this.dir, GUARD_FILE);
            let seeded = false;
            try {
                const text = await readFile(file, 'utf8');
                if (this.stopped) return;
                // A tuning file wins over whatever the entry config implied.
                this.config = resolveGuardConfig(JSON.parse(text));
            }
            catch (error) {
                // Missing is normal on first run; a broken file is reported once and
                // then overwritten with defaults, because a guard that cannot start
                // is worse than one with stock values.
                if (error?.code !== 'ENOENT') await appendLog(this.dir, `guard.json unreadable (${error?.message ?? error}) — 用默认值`);
                seeded = true;
            }
            if (seeded) {
                await writeJsonAtomic(file, { ...this.config, _note: '改这里重启后生效；enabled:false 只关砍任务，endpoint.json 仍会写。' });
                if (this.stopped) return;
            }
            await appendLog(this.dir, `guard start url=${this.baseUrl} enabled=${this.config.enabled} soft=${this.config.softFloorGb}GB hard=${this.config.hardFloorGb}GB`);
        }
        catch {
            // Publishing still works even if the tuning file cannot be written.
        }
        if (this.stopped) return;
        await this.tick();
        // stop() may have run while tick() was in flight.
        if (this.stopped) return;
        this.timer = setInterval(() => { void this.tick(); }, this.config.pollMs);
        if (typeof this.timer.unref === 'function') this.timer.unref();
    }

    stop() {
        this.stopped = true;
        if (this.timer !== null) clearInterval(this.timer);
        this.timer = null;
    }

    /** The endpoint in use right now. */
    get baseUrl() {
        return String(this.baseUrlOf() ?? '').replace(/\/+$/u, '');
    }

    /** One sample: read ComfyUI, publish the endpoint, and act only if warranted. */
    async tick() {
        if (this.ticking) return;
        this.ticking = true;
        try {
            await this.#sample();
        }
        catch {
            // Errors are reported through the status file, never thrown at the host.
        }
        finally {
            this.ticking = false;
        }
    }

    async #sample() {
        const queue = await this.#json('/queue');
        if (queue === undefined) {
            if (this.online !== false) {
                this.online = false;
                await appendLog(this.dir, `comfyui offline (${this.baseUrl})`);
                this.log(`guard: ComfyUI 没响应（${this.baseUrl}），守护待机`);
            }
            await this.#publish({ running: 0, pending: 0 });
            return;
        }
        if (this.online !== true) {
            this.online = true;
            await appendLog(this.dir, 'comfyui online');
        }
        // ComfyUI 的 /queue 把条目发成数组 `[number, prompt_id, prompt, extra, outputs]`，
        // 而它的客户端会把数组折成对象。两种形状都得认：只认对象的话，running 永远是空，
        // 守护就变成"装上了但永远不动作"——受控测试正是这么发现的。
        const running = promptIdsOf(queue.queue_running);
        const pending = (queue.queue_pending ?? []).length;
        const freeBytes = freemem();

        if (running.length === 0) {
            if (this.job !== null) await appendLog(this.dir, `job done ${this.job.promptId} (guard saw ${Math.round((Date.now() - this.job.startedAt) / 1000)}s)`);
            this.job = null;
            await this.#publish({ running: 0, pending, freeBytes });
            return;
        }

        const promptId = running[0];
        if (this.job === null || this.job.promptId !== promptId) {
            this.job = { promptId, startedAt: Date.now(), freeAtStart: freeBytes, minFree: freeBytes };
            await appendLog(this.dir, `job start ${promptId} free=${(freeBytes / GB).toFixed(2)}GB`);
        }
        if (freeBytes < this.job.minFree) this.job.minFree = freeBytes;

        const paused = Date.now() < this.pausedUntil;
        const cooldownActive = (Date.now() - (this.lastInterrupt.get(promptId) ?? 0)) < this.config.cooldownMs;
        const decision = decideGuard({
            running: running.length,
            freeBytes,
            jobFreeBytes: this.job.freeAtStart,
            cooldownActive,
            paused,
        }, this.config);
        this.stats.ticks += 1;
        this.stats.lastReason = decision.reason;

        if (decision.action === 'interrupt') {
            await this.#interrupt(promptId, decision.reason, freeBytes);
        }
        await this.#publish({ running: running.length, pending, freeBytes, promptId });
    }

    /** Stop the running prompt — nothing else. No restart, no re-queue. */
    async #interrupt(promptId, reason, freeBytes) {
        this.lastInterrupt.set(promptId, Date.now());
        this.interruptLog = this.interruptLog.filter((entry) => Date.now() - entry.at < this.config.breakerWindowMs);
        const ok = await this.#post('/interrupt', { prompt_id: promptId });
        this.interruptLog.push({ promptId, at: Date.now() });
        this.stats.interrupts += 1;
        this.stats.lastInterruptAt = new Date().toISOString();
        this.stats.lastInterruptPrompt = promptId;
        const line = `interrupt ${promptId} ${ok ? 'sent' : 'FAILED'} free=${(freeBytes / GB).toFixed(2)}GB — ${reason}`;
        await appendLog(this.dir, line);
        this.log(`guard: ${line}`);
        const distinctPrompts = new Set(this.interruptLog.map((entry) => entry.promptId)).size;
        if (distinctPrompts >= this.config.maxInterrupts) {
            this.pausedUntil = Date.now() + this.config.breakerPauseMs;
            await appendLog(this.dir, `breaker open for ${Math.round(this.config.breakerPauseMs / 60000)}min after ${distinctPrompts} distinct prompts — 水位可能配得太高，先别继续砍`);
            this.log('guard: 熔断——10 分钟内砍得太多，守护暂停 30 分钟（看 guard.json 的水位）');
        }
    }

    /** endpoint.json: the live address plus enough state for an outside process to judge. */
    async #publish(sample) {
        const freeBytes = typeof sample.freeBytes === 'number' ? sample.freeBytes : freemem();
        const payload = {
            baseUrl: this.baseUrl,
            online: this.online === true,
            updatedAt: new Date().toISOString(),
            queue: { running: sample.running ?? 0, pending: sample.pending ?? 0, promptId: sample.promptId ?? null },
            memory: {
                freeSystemGb: round(freeBytes / GB),
                totalSystemGb: round(totalmem() / GB),
                jobFreeAtStartGb: this.job === null ? null : round(this.job.freeAtStart / GB),
            },
            guard: {
                enabled: this.config.enabled,
                paused: Date.now() < this.pausedUntil,
                pausedUntil: Date.now() < this.pausedUntil ? new Date(this.pausedUntil).toISOString() : null,
                softFloorGb: this.config.softFloorGb,
                hardFloorGb: this.config.hardFloorGb,
                lastReason: this.stats.lastReason,
                interrupts: this.stats.interrupts,
                lastInterruptAt: this.stats.lastInterruptAt,
                lastInterruptPrompt: this.stats.lastInterruptPrompt,
            },
            source: 'dsh-comfy-suite guard',
        };
        this.lastPublishAt = Date.now();
        try {
            await writeJsonAtomic(join(this.dir, ENDPOINT_FILE), payload);
        }
        catch {
            // Publishing is a convenience; a read-only data dir must not break runs.
        }
    }

    /** GET one JSON endpoint, undefined on any failure (offline, timeout, non-JSON). */
    async #json(path) {
        try {
            const response = await fetch(`${this.baseUrl}${path}`, { signal: AbortSignal.timeout(2000) });
            if (!response.ok) return undefined;
            return await response.json();
        }
        catch {
            return undefined;
        }
    }

    /** POST one small JSON body; true when the server answered 2xx. */
    async #post(path, body) {
        try {
            const response = await fetch(`${this.baseUrl}${path}`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(4000),
            });
            return response.ok;
        }
        catch {
            return false;
        }
    }

    /** For a future panel route / diagnostics call. */
    status() {
        return {
            baseUrl: this.baseUrl,
            online: this.online === true,
            enabled: this.config.enabled,
            paused: Date.now() < this.pausedUntil,
            job: this.job === null ? null : { promptId: this.job.promptId, startedAt: new Date(this.job.startedAt).toISOString() },
            stats: { ...this.stats, pausedUntil: this.pausedUntil === 0 ? null : new Date(this.pausedUntil).toISOString() },
            config: this.config,
        };
    }
}

function round(value) {
    return Math.round(value * 100) / 100;
}

/**
 * Prompt ids from a `/queue` list, whichever shape it arrives in.
 * ComfyUI sends `[[number, promptId, prompt, extra, outputs], …]`; some
 * wrappers/older builds send `[{prompt_id}, …]`.
 */
export function promptIdsOf(list) {
    if (!Array.isArray(list)) return [];
    const ids = [];
    for (const item of list) {
        const id = Array.isArray(item) ? item[1] : item?.prompt_id;
        if (typeof id === 'string' && id !== '') ids.push(id);
    }
    return ids;
}

/**
 * Start the guard for one plugin activation.
 * @returns a disposer for `ctx.effect`.
 */
export function startMemoryGuard(options) {
    const guard = new MemoryGuard(options);
    void guard.start();
    return () => guard.stop();
}

// 2026-12-14 受控测试结论：ComfyUI 的 /queue 条目是数组 [number, prompt_id, …]。
// 早一版只读 item.prompt_id，running 永远是空 —— 守护"装上了但从不动作"。
// promptIdsOf() 两种形状都认；改动后热重载即可生效（内容变更才会触发 Loader 重载）。
