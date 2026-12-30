/**
 * 内存守护的离线测试。
 *
 * 两半：
 *   · `decideGuard` / `resolveGuardConfig` 是纯函数，把「什么水位该砍」的判据逐条钉住
 *     —— 这是整套守护里唯一会毁掉用户任务的决定，不能靠手测。
 *   · `MemoryGuard` 用一个假 ComfyUI 跑：验证 endpoint.json 会不会写、离线会不会记、
 *     以及硬水位时到底有没有真的发 /interrupt、熔断之后还发不发。
 *
 * 不碰真 ComfyUI、不改用户数据：数据目录用 %TEMP%。
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryGuard, decideGuard, promptIdsOf, resolveGuardConfig, DEFAULT_GUARD, ENDPOINT_FILE, GUARD_FILE } from './lib/guard.js';

const failures = [];
function check(label, condition, detail) {
    if (condition) process.stdout.write(`ok - ${label}\n`);
    else {
        failures.push(label);
        process.stdout.write(`FAIL - ${label}${detail !== undefined ? ` :: ${JSON.stringify(detail).slice(0, 400)}` : ''}\n`);
    }
}

const GB = 1024 ** 3;
const base = resolveGuardConfig({});

// ── 配置夹紧 ────────────────────────────────────────────────────────────────
check('defaults are complete', base.pollMs === DEFAULT_GUARD.pollMs && base.softFloorGb === DEFAULT_GUARD.softFloorGb, base);
check('out-of-range values clamp', resolveGuardConfig({ pollMs: 1, softFloorGb: -5, dropMb: -1 }).pollMs === 1000, resolveGuardConfig({ pollMs: 1 }));
check('soft floor can sit below hard floor without exploding', resolveGuardConfig({ softFloorGb: 0.2 })?.softFloorGb === 0.2, true);
check('enabled:false is respected', resolveGuardConfig({ enabled: false }).enabled === false, true);
check('garbage input falls back to defaults', resolveGuardConfig({ pollMs: 'abc' }).pollMs === DEFAULT_GUARD.pollMs, true);

// ── 判据矩阵 ────────────────────────────────────────────────────────────────
const cfg = resolveGuardConfig({ softFloorGb: 1.2, hardFloorGb: 0.6, dropMb: 400 });
const running = { running: 1 };

check('idle never acts', decideGuard({ ...running, running: 0, freeBytes: 0.1 * GB, jobFreeBytes: 2 * GB }, cfg).action === 'none', true);
check('disabled never acts', decideGuard({ ...running, freeBytes: 0.1 * GB, jobFreeBytes: 2 * GB }, { ...cfg, enabled: false }).action === 'none', true);
check('breaker never acts', decideGuard({ ...running, freeBytes: 0.1 * GB, jobFreeBytes: 2 * GB, paused: true }, cfg).reason === 'breaker-open', true);

const hard = decideGuard({ ...running, freeBytes: 0.4 * GB, jobFreeBytes: 2 * GB }, cfg);
check('hard floor interrupts regardless of starting point', hard.action === 'interrupt' && /hard floor/u.test(hard.reason), hard);

const dropped = decideGuard({ ...running, freeBytes: 1.0 * GB, jobFreeBytes: 2.0 * GB }, cfg);
check('soft floor + a real drop interrupts', dropped.action === 'interrupt' && /soft floor/u.test(dropped.reason), dropped);

const stable = decideGuard({ ...running, freeBytes: 1.0 * GB, jobFreeBytes: 1.1 * GB }, cfg);
check('a machine that was already low is not killed', stable.action === 'none' && /low but stable/u.test(stable.reason), stable);

const above = decideGuard({ ...running, freeBytes: 3 * GB, jobFreeBytes: 4 * GB }, cfg);
check('comfortable memory does nothing', above.action === 'none' && above.reason === 'above-floor', above);

const cooled = decideGuard({ ...running, freeBytes: 1.0 * GB, jobFreeBytes: 2.0 * GB, cooldownActive: true }, cfg);
check('cooldown suppresses a second interrupt', cooled.action === 'none' && cooled.reason === 'cooldown', cooled);

// /queue 的真实形状是数组条目；只认对象会让守护永远看不见任务。
check('queue ids are read from array entries', JSON.stringify(promptIdsOf([[1, 'p1', {}, {}, []], [2, 'p2', {}, {}, []]])) === '["p1","p2"]', promptIdsOf([[1, 'p1']]));
check('queue ids are read from object entries too', JSON.stringify(promptIdsOf([{ prompt_id: 'p3' }, {}])) === '["p3"]', promptIdsOf([{ prompt_id: 'p3' }]));
check('junk queue entries are ignored', promptIdsOf(null).length === 0 && promptIdsOf([null, 'x', [1]]).length === 0, true);

// ── 守护本体（假 ComfyUI） ──────────────────────────────────────────────────
const dir = await mkdtemp(join(tmpdir(), 'dsh-guard-test-'));
const calls = { interrupt: [], get: [] };
let queueReply = { queue_running: [], queue_pending: [] };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    calls.get.push(path);
    if (path === '/queue') return new Response(JSON.stringify(queueReply), { status: 200, headers: { 'content-type': 'application/json' } });
    if (path === '/interrupt') {
        calls.interrupt.push(JSON.parse(init?.body ?? '{}'));
        return new Response('{}', { status: 200 });
    }
    return new Response('not found', { status: 404 });
};

try {
    // 硬水位设成不可能达到的值：只要有任务在跑就必须砍。
    const guard = new MemoryGuard({ baseUrl: 'http://fake-comfyui:1234', dir, config: { hardFloorGb: 64, maxInterrupts: 2 }, log: () => { } });
    await guard.start();
    check('guard seeds the tuning file', (await readFile(join(dir, GUARD_FILE), 'utf8')).includes('softFloorGb'), true);

    let published = JSON.parse(await readFile(join(dir, ENDPOINT_FILE), 'utf8'));
    check('endpoint.json is published while idle', published.baseUrl === 'http://fake-comfyui:1234' && published.online === true, published);
    check('endpoint.json reports the queue', published.queue.running === 0, published.queue);
    check('idle job is null in status', guard.status().job === null, guard.status().job);

    // 一条任务在跑 → 硬水位 → 应该 interrupt 一次
    queueReply = { queue_running: [[1, 'prompt-A', {}, {}, []]], queue_pending: [] };
    await guard.tick();
    check('hard floor sends /interrupt for the running prompt', calls.interrupt.length === 1 && calls.interrupt[0].prompt_id === 'prompt-A', calls.interrupt);
    check('status counts the interrupt', guard.status().stats.interrupts === 1, guard.status().stats);
    published = JSON.parse(await readFile(join(dir, ENDPOINT_FILE), 'utf8'));
    check('endpoint.json reflects the running job', published.queue.promptId === 'prompt-A' && published.guard.interrupts === 1, published.guard);

    // 同一条 prompt 冷却中 → 不再砍
    await guard.tick();
    check('cooldown stops a second interrupt for the same prompt', calls.interrupt.length === 1, calls.interrupt);

    // 换一条 prompt，就再砍一次；到 maxInterrupts=2 后熔断
    queueReply = { queue_running: [[2, 'prompt-B', {}, {}, []]], queue_pending: [] };
    await guard.tick();
    check('a new prompt is judged on its own', calls.interrupt.length === 2 && calls.interrupt[1].prompt_id === 'prompt-B', calls.interrupt);
    check('breaker opens at maxInterrupts', guard.status().paused === true, guard.status());

    queueReply = { queue_running: [[3, 'prompt-C', {}, {}, []]], queue_pending: [] };
    await guard.tick();
    check('breaker really stops further interrupts', calls.interrupt.length === 2, calls.interrupt);
    guard.stop();

    // 离线：不抛错，并标记 online:false
    queueReply = null;
    const offlineFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error('ECONNREFUSED'); };
    const offline = new MemoryGuard({ baseUrl: 'http://fake-comfyui:1234', dir: join(dir, 'offline'), config: {}, log: () => { } });
    await offline.start();
    const offlineState = JSON.parse(await readFile(join(dir, 'offline', ENDPOINT_FILE), 'utf8'));
    check('offline is reported, not thrown', offlineState.online === false, offlineState);
    check('offline still publishes the address', offlineState.baseUrl === 'http://fake-comfyui:1234', offlineState.baseUrl);
    offline.stop();
    globalThis.fetch = offlineFetch;

    // stop() while start() is still awaiting disk/tick must never leave a timer.
    const racing = new MemoryGuard({ baseUrl: 'http://fake-comfyui:1234', dir: join(dir, 'race'), config: { enabled: false }, log: () => { } });
    const starting = racing.start();
    racing.stop();
    await starting;
    check('stop during async start leaves no polling timer', racing.timer === null && racing.stopped === true, { timer: racing.timer, stopped: racing.stopped });
}
finally {
    globalThis.fetch = realFetch;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

if (failures.length > 0) {
    process.stdout.write(`\n${failures.length} check(s) failed\n`);
    process.exit(1);
}
process.stdout.write('\nall guard checks passed\n');

