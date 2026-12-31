import { RunResult } from '../types';

/**
 * Checks whether JavaScript code relies on Node.js-specific APIs
 * that must execute on the backend server instead of the browser Web Worker.
 */
export function requiresNodeRuntime(code: string): boolean {
    return /\b(require\s*\(|process\.|__dirname|__filename|Buffer\.)/.test(code)
        || /^\s*import\s+.*from\s+['"](?!https?:\/\/)/m.test(code);
}

/**
 * Executes pure JavaScript inside an isolated Web Worker directly in the browser.
 * - Instant execution (~1–10ms, zero network latency)
 * - Supports Promises, async/await, .then()/.catch(), and timers
 * - Terminates automatically on infinite loops (5s timeout)
 * - Works 100% offline
 */
export function runJavaScriptInBrowser(code: string, timeoutMs: number = 5000): Promise<RunResult> {
    return new Promise((resolve) => {
        if (typeof Worker === 'undefined' || typeof Blob === 'undefined') {
            resolve({ output: '', error: 'Web Worker is not supported in this browser.' });
            return;
        }

        const workerScript = `
            const formatValue = (arg) => {
                if (arg instanceof Error) {
                    return arg.stack || (arg.name + ': ' + arg.message);
                }
                if (arg === undefined) return 'undefined';
                if (arg === null) return 'null';
                if (typeof arg === 'symbol') return arg.toString();
                if (typeof arg === 'function') return arg.toString();
                if (typeof arg === 'object') {
                    try {
                        const seen = new WeakSet();
                        return JSON.stringify(arg, (key, value) => {
                            if (typeof value === 'object' && value !== null) {
                                if (seen.has(value)) return '[Circular]';
                                seen.add(value);
                            }
                            if (typeof value === 'bigint') return value.toString() + 'n';
                            return value;
                        }, 2);
                    } catch (e) {
                        return String(arg);
                    }
                }
                return String(arg);
            };

            let pendingTimers = 0;
            let doneSent = false;
            let output = '';
            let errorOutput = '';

            const sendDone = () => {
                if (doneSent) return;
                doneSent = true;
                self.postMessage({ type: 'done', output, error: errorOutput || undefined });
            };

            const origLog = console.log;
            console.log = (...args) => {
                output += args.map(formatValue).join(' ') + '\\n';
            };
            console.warn = (...args) => {
                output += '[WARN] ' + args.map(formatValue).join(' ') + '\\n';
            };
            console.error = (...args) => {
                errorOutput += args.map(formatValue).join(' ') + '\\n';
            };
            console.info = console.log;

            // Track active timers so async code finishes cleanly
            const origSetTimeout = self.setTimeout.bind(self);
            const origClearTimeout = self.clearTimeout.bind(self);
            const activeTimers = new Set();

            self.setTimeout = (fn, delay, ...args) => {
                pendingTimers++;
                let id;
                id = origSetTimeout(() => {
                    activeTimers.delete(id);
                    pendingTimers = Math.max(0, pendingTimers - 1);
                    try {
                        if (typeof fn === 'function') fn(...args);
                    } catch (err) {
                        errorOutput += formatValue(err) + '\\n';
                    }
                    if (pendingTimers === 0) {
                        origSetTimeout(sendDone, 20);
                    }
                }, delay);
                activeTimers.add(id);
                return id;
            };

            self.clearTimeout = (id) => {
                if (activeTimers.has(id)) {
                    activeTimers.delete(id);
                    pendingTimers = Math.max(0, pendingTimers - 1);
                }
                return origClearTimeout(id);
            };

            self.addEventListener('unhandledrejection', (event) => {
                errorOutput += 'Unhandled Promise Rejection: ' + formatValue(event.reason) + '\\n';
            });

            self.onmessage = async (event) => {
                const userCode = event.data;
                try {
                    const fn = new Function(userCode);
                    const result = fn();
                    if (result && typeof result.then === 'function') {
                        await result;
                    }
                } catch (err) {
                    errorOutput += formatValue(err) + '\\n';
                }

                // Wait briefly for Promise microtasks (.then/.catch) to flush
                origSetTimeout(() => {
                    if (pendingTimers === 0) {
                        sendDone();
                    }
                }, 25);
            };
        `;

        const blob = new Blob([workerScript], { type: 'application/javascript' });
        const blobUrl = URL.createObjectURL(blob);
        const worker = new Worker(blobUrl);

        let settled = false;
        const cleanup = () => {
            worker.terminate();
            URL.revokeObjectURL(blobUrl);
        };

        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve({
                output: '',
                error: `Execution timed out after ${timeoutMs / 1000}s (possible infinite loop).`
            });
        }, timeoutMs);

        worker.onmessage = (event) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            cleanup();
            resolve({
                output: event.data?.output || '',
                error: event.data?.error || undefined
            });
        };

        worker.onerror = (event) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            cleanup();
            resolve({
                output: '',
                error: event.message || 'Runtime Error'
            });
        };

        worker.postMessage(code);
    });
}

