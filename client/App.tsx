import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Header } from './components/Header';
import { Sidebar } from './components/Sidebar';
import { EditorPanel } from './components/EditorPanel';
import { TerminalPanel, OutputContent } from './components/TerminalPanel';
import { AboutModal } from './components/AboutModal';
import { Trash2, AlertTriangle, X } from 'lucide-react';
import { SupportedLanguage, TaskItem, TerminalEntry, RunResult } from './types';
import { LANGUAGES, DEFAULT_TEMPLATES } from './constants';
import { runJavaScriptInBrowser, requiresNodeRuntime } from './utils/jsRunner';

const SOLUTIONS_STORAGE_KEY = 'zerog_task_solutions';
const SCRATCH_STORAGE_KEY = 'zerog_scratch_code';
const STORAGE_LIMIT_BYTES = 5 * 1024 * 1024; // ~5 MB typical browser localStorage quota
const STORAGE_WARN_RATIO = 0.8; // Warn at 80% usage

type StorageWarningState = {
    level: 'warning' | 'full';
    usedMB: string;
    percent: number;
    message: string;
} | null;

function getLocalStorageUsageBytes(): number {
    try {
        let total = 0;
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i) || '';
            const val = localStorage.getItem(key) || '';
            total += (key.length + val.length) * 2; // UTF-16 bytes
        }
        return total;
    } catch {
        return 0;
    }
}

function isQuotaExceededError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const e = err as { name?: string; code?: number };
    return (
        e.name === 'QuotaExceededError' ||
        e.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
        e.code === 22 ||
        e.code === 1014
    );
}

function loadSavedSolutions(): Record<string, string> {
    try {
        const raw = localStorage.getItem(SOLUTIONS_STORAGE_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

export const App: React.FC = () => {
    const [language, setLanguage] = useState<SupportedLanguage>('javascript');
    const [autoRun, setAutoRun] = useState<boolean>(() => {
        try {
            const saved = localStorage.getItem('zerog_autorun');
            return saved !== null ? JSON.parse(saved) : false;
        } catch { return false; }
    });
    const [autoSuggest, setAutoSuggest] = useState<boolean>(() => {
        try {
            const saved = localStorage.getItem('zerog_autosuggest');
            return saved !== null ? JSON.parse(saved) : true;
        } catch { return true; }
    });
    const [isDark, setIsDark] = useState<boolean>(() => {
        try {
            const saved = localStorage.getItem('zerog_theme');
            return saved !== null ? saved === 'dark' : true;
        } catch { return true; }
    });
    const [tasks, setTasks] = useState<TaskItem[]>(() => {
        try {
            const saved = localStorage.getItem('zerog_compiler_tasks');
            return saved ? JSON.parse(saved) : [];
        } catch (e) {
            console.error('Failed to load tasks from localStorage:', e);
            return [];
        }
    });
    const [activeTaskId, setActiveTaskId] = useState<string | number | null>(() => {
        try {
            const saved = localStorage.getItem('zerog_active_task_id');
            return saved ? JSON.parse(saved) : null;
        } catch (e) {
            return null;
        }
    });
    const solutionsRef = useRef<Record<string, string>>(loadSavedSolutions());
    const [code, setCode] = useState<string>(() => {
        try {
            const savedActive = localStorage.getItem('zerog_active_task_id');
            const parsedId = savedActive ? JSON.parse(savedActive) : null;
            const solutions = loadSavedSolutions();
            if (parsedId !== null && typeof solutions[String(parsedId)] === 'string') {
                return solutions[String(parsedId)];
            }
            return localStorage.getItem(SCRATCH_STORAGE_KEY) || '';
        } catch {
            return '';
        }
    });
    const [storageWarning, setStorageWarning] = useState<StorageWarningState>(null);
    const [terminalEntries, setTerminalEntries] = useState<TerminalEntry[]>([]);
    const [isRunning, setIsRunning] = useState<boolean>(false);
    const [isSidebarOpen, setIsSidebarOpen] = useState<boolean>(true);
    const [isTerminalCollapsed, setIsTerminalCollapsed] = useState<boolean>(false);
    const [isSplitScreen, setIsSplitScreen] = useState<boolean>(() => {
        try {
            const saved = localStorage.getItem('zerog_splitscreen');
            return saved !== null ? JSON.parse(saved) : false;
        } catch { return false; }
    });
    const [isAboutOpen, setIsAboutOpen] = useState<boolean>(false);

    const debounceTimerRef = useRef<NodeJS.Timeout | null>(null);
    const saveTimerRef     = useRef<NodeJS.Timeout | null>(null);
    const splitOutputRef   = useRef<HTMLDivElement>(null);

    // Keep live refs to avoid stale closure issues in async callbacks & timers
    const codeRef         = useRef<string>(code);
    codeRef.current       = code;
    const activeTaskIdRef = useRef<string | number | null>(activeTaskId);
    activeTaskIdRef.current = activeTaskId;
    const languageRef     = useRef<SupportedLanguage>(language);
    languageRef.current   = language;
    const isRunningRef    = useRef<boolean>(isRunning);
    isRunningRef.current  = isRunning;

    const updateStorageStatus = useCallback((quotaErrorMessage?: string) => {
        const bytes = getLocalStorageUsageBytes();
        const percent = Math.min(100, Math.round((bytes / STORAGE_LIMIT_BYTES) * 100));
        const usedMB = (bytes / (1024 * 1024)).toFixed(2);

        if (quotaErrorMessage || percent >= 95) {
            setStorageWarning({
                level: 'full',
                usedMB,
                percent,
                message: quotaErrorMessage || `Local storage is almost full (${usedMB} MB / 5 MB). Clear storage to avoid browser slowdown.`
            });
        } else if (bytes >= STORAGE_LIMIT_BYTES * STORAGE_WARN_RATIO) {
            setStorageWarning({
                level: 'warning',
                usedMB,
                percent,
                message: `Local storage is ${percent}% full (${usedMB} MB / 5 MB). Consider clearing old saved data.`
            });
        } else {
            setStorageWarning(null);
        }
    }, []);

    const persistCurrentSolutions = useCallback(() => {
        try {
            localStorage.setItem(SOLUTIONS_STORAGE_KEY, JSON.stringify(solutionsRef.current));
            updateStorageStatus();
        } catch (err) {
            if (isQuotaExceededError(err)) {
                updateStorageStatus('Local storage is full! Your latest answer could not be saved. Click "Clear Local Storage" to free up space.');
            } else {
                console.error('Failed to save solutions to localStorage:', err);
            }
        }
    }, [updateStorageStatus]);

    const scheduleSaveCode = useCallback((taskId: string | number | null, value: string) => {
        if (taskId !== null) {
            solutionsRef.current[String(taskId)] = value;
        }
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        saveTimerRef.current = setTimeout(() => {
            if (taskId !== null) {
                persistCurrentSolutions();
            } else {
                try {
                    localStorage.setItem(SCRATCH_STORAGE_KEY, value);
                    updateStorageStatus();
                } catch (err) {
                    if (isQuotaExceededError(err)) {
                        updateStorageStatus('Local storage is full! Your latest code could not be saved. Click "Clear Local Storage" to free up space.');
                    }
                }
            }
        }, 400);
    }, [persistCurrentSolutions, updateStorageStatus]);

    const handleClearLocalStorage = useCallback(() => {
        if (!window.confirm('Clear all saved answers and questions from local storage to free up space? Your theme preference will be kept.')) {
            return;
        }
        try {
            if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
            localStorage.removeItem(SOLUTIONS_STORAGE_KEY);
            localStorage.removeItem(SCRATCH_STORAGE_KEY);
            localStorage.removeItem('zerog_compiler_tasks');
            localStorage.removeItem('zerog_active_task_id');
            localStorage.removeItem('zerog_paste_text');
        } catch (err) {
            console.error('Failed to clear localStorage:', err);
        }
        solutionsRef.current = {};
        setTasks([]);
        setActiveTaskId(null);
        setCode('');
        setTerminalEntries([]);
        setStorageWarning(null);
    }, []);

    // Check localStorage usage on initial mount and clean up save timer on unmount
    useEffect(() => {
        updateStorageStatus();
        return () => {
            if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
        };
    }, [updateStorageStatus]);

    // Anonymous Visitor ID (Stored in localStorage, generated cleanly)
    const visitorIdRef = useRef<string>('');
    useEffect(() => {
        try {
            let vid = localStorage.getItem('zerog_visitor_id');
            if (!vid || !/^[a-f0-9\-]{8,64}$/.test(vid)) {
                vid = 'v_' + Math.random().toString(36).substring(2, 12) + '_' + Date.now().toString(36);
                localStorage.setItem('zerog_visitor_id', vid);
            }
            visitorIdRef.current = vid;

            // Send visit beacon to backend
            fetch('/api/visit', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ visitorId: vid })
            }).catch(() => {});

            // Initialize Socket.IO connection for real-time presence
            const ioGlobal = (window as any).io;
            if (typeof ioGlobal === 'function') {
                const socket = ioGlobal({
                    path: '/socket.io',
                    query: { visitorId: vid },
                    reconnectionAttempts: 5
                });

                // Heartbeat every 30 seconds
                const hbTimer = setInterval(() => {
                    if (socket.connected) {
                        socket.emit('heartbeat');
                    }
                }, 30000);

                return () => {
                    clearInterval(hbTimer);
                    socket.disconnect();
                };
            }
        } catch (_) {}
    }, []);

    // Sync theme on <html> element + persist to localStorage
    useEffect(() => {
        document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
        try { localStorage.setItem('zerog_theme', isDark ? 'dark' : 'light'); } catch {}
    }, [isDark]);

    // Persist settings
    useEffect(() => {
        try { localStorage.setItem('zerog_autorun', JSON.stringify(autoRun)); } catch {}
    }, [autoRun]);

    useEffect(() => {
        try { localStorage.setItem('zerog_autosuggest', JSON.stringify(autoSuggest)); } catch {}
    }, [autoSuggest]);

    useEffect(() => {
        try { localStorage.setItem('zerog_splitscreen', JSON.stringify(isSplitScreen)); } catch {}
    }, [isSplitScreen]);

    // Persist tasks in localStorage
    useEffect(() => {
        try {
            localStorage.setItem('zerog_compiler_tasks', JSON.stringify(tasks));
            updateStorageStatus();
        } catch (e) {
            if (isQuotaExceededError(e)) {
                updateStorageStatus('Local storage is full! Could not save tasks. Click "Clear Local Storage" to free up space.');
            } else {
                console.error('Failed to save tasks to localStorage:', e);
            }
        }
    }, [tasks, updateStorageStatus]);

    // Persist activeTaskId in localStorage
    useEffect(() => {
        try {
            if (activeTaskId !== null) {
                localStorage.setItem('zerog_active_task_id', JSON.stringify(activeTaskId));
            } else {
                localStorage.removeItem('zerog_active_task_id');
            }
        } catch (e) {
            console.error('Failed to save activeTaskId to localStorage:', e);
        }
    }, [activeTaskId]);

    // Run Code Implementation — reads fresh live values and replaces output cleanly
    const executeCode = useCallback(async (codeToRun?: any) => {
        if (isRunningRef.current) return;

        // If called from onClick button, codeToRun is a MouseEvent object; guard against that!
        const currentCode = typeof codeToRun === 'string' ? codeToRun : codeRef.current;
        const currentLang = languageRef.current;

        if (!currentCode || typeof currentCode !== 'string' || currentCode.trim() === '') {
            setTerminalEntries([]);
            return;
        }

        setIsRunning(true);
        isRunningRef.current = true;

        try {
            let data: RunResult;

            // Fast path: run pure JavaScript directly in an isolated browser Web Worker
            // (~1–10ms, zero network latency, works offline, supports Promises/timers).
            // Falls back to the backend server for Node-specific APIs (require, process, etc.).
            if (currentLang === 'javascript' && !requiresNodeRuntime(currentCode)) {
                data = await runJavaScriptInBrowser(currentCode);
            } else {
                const res = await fetch('/run', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        code: currentCode,
                        language: currentLang,
                        visitorId: visitorIdRef.current || 'unknown'
                    })
                });
                data = await res.json();
            }

            const newEntries: TerminalEntry[] = [];

            if (data.output && data.output.trim() !== '') {
                newEntries.push({
                    id: Math.random().toString(36).substring(2, 9),
                    type: 'stdout',
                    content: data.output,
                    timestamp: new Date().toLocaleTimeString()
                });
            }

            if (data.error) {
                newEntries.push({
                    id: Math.random().toString(36).substring(2, 9),
                    type: 'stderr',
                    content: data.error,
                    timestamp: new Date().toLocaleTimeString()
                });
            }

            setTerminalEntries(newEntries);
        } catch (err: any) {
            let errorMsg = err.message || 'Execution failed';
            if (errorMsg === 'Failed to fetch') {
                errorMsg = 'Cannot connect to server at /run. Please verify the backend is active on port 3001.';
            }

            setTerminalEntries([
                {
                    id: Math.random().toString(36).substring(2, 9),
                    type: 'stderr',
                    content: errorMsg,
                    timestamp: new Date().toLocaleTimeString()
                }
            ]);
        } finally {
            setIsRunning(false);
            isRunningRef.current = false;
        }
    }, []);

    // Global keyboard shortcut (Ctrl+Enter / Cmd+Enter)
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                executeCode();
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [executeCode]);

    // Handle Code Change with robust live debounce + debounced localStorage save
    const handleCodeChange = (newCode: string) => {
        setCode(newCode);
        codeRef.current = newCode;
        scheduleSaveCode(activeTaskIdRef.current, newCode);

        if (autoRun) {
            if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
            debounceTimerRef.current = setTimeout(() => {
                executeCode(newCode);
            }, 350);
        }
    };

    // Toggle Auto Run
    const handleToggleAutoRun = (enabled: boolean) => {
        setAutoRun(enabled);
        if (enabled && codeRef.current && codeRef.current.trim() !== '') {
            executeCode(codeRef.current);
        }
    };

    // Language Change
    const handleLanguageChange = (newLang: SupportedLanguage) => {
        setLanguage(newLang);
        languageRef.current = newLang;
        if (autoRun && codeRef.current && codeRef.current.trim() !== '') {
            executeCode(codeRef.current);
        }
    };

    // Reset code
    const handleReset = () => {
        if (window.confirm('Clear code in the editor?')) {
            setCode('');
        }
    };

    // Save File
    const handleSave = async () => {
        const langConfig = LANGUAGES[language];
        try {
            if ('showSaveFilePicker' in window) {
                const handle = await (window as any).showSaveFilePicker({
                    suggestedName: langConfig.fileName
                });
                const writable = await handle.createWritable();
                await writable.write(code);
                await writable.close();
            } else {
                const blob = new Blob([code], { type: 'text/plain;charset=utf-8' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = langConfig.fileName;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                URL.revokeObjectURL(url);
            }
        } catch (err: any) {
            if (err.name !== 'AbortError') {
                console.error('Save failed:', err);
            }
        }
    };

    // Task Selection — saves current answer and restores previously saved answer
    const handleSelectTask = (task: TaskItem) => {
        if (saveTimerRef.current) {
            clearTimeout(saveTimerRef.current);
            saveTimerRef.current = null;
        }

        // Flush the previous task's latest code before switching away
        const prevTaskId = activeTaskIdRef.current;
        if (prevTaskId !== null) {
            solutionsRef.current[String(prevTaskId)] = codeRef.current;
            persistCurrentSolutions();
        }

        setActiveTaskId(task.id);
        activeTaskIdRef.current = task.id;

        const savedAnswer = solutionsRef.current[String(task.id)];
        if (typeof savedAnswer === 'string' && savedAnswer.length > 0) {
            setCode(savedAnswer);
            codeRef.current = savedAnswer;
            return;
        }

        let commentSymbol = '//';
        if (language === 'python') commentSymbol = '#';

        let header = `${commentSymbol} ========================================================\n`;
        header += `${commentSymbol} TASK #${task.id}: ${task.title}\n`;
        header += `${commentSymbol} ========================================================\n`;
        header += `${commentSymbol} ${task.content.replace(/\n/g, `\n${commentSymbol} `)}\n`;

        if (task.examples && task.examples.length > 0) {
            header += `${commentSymbol}\n${commentSymbol} Examples:\n`;
            task.examples.forEach((ex, idx) => {
                header += `${commentSymbol}  ${idx + 1}. Input: ${ex.input} => Output: ${ex.output}\n`;
            });
        }
        header += `\n`;

        solutionsRef.current[String(task.id)] = header;
        setCode(header);
        codeRef.current = header;
        persistCurrentSolutions();
    };

    return (
        <div className="flex flex-col h-screen w-full overflow-hidden font-sans select-none" style={{ backgroundColor: 'var(--bg-app)', color: 'var(--text-primary)' }}>
            {/* Header */}
            <Header
                language={language}
                onLanguageChange={handleLanguageChange}
                autoRun={autoRun}
                onAutoRunToggle={handleToggleAutoRun}
                autoSuggest={autoSuggest}
                onAutoSuggestToggle={setAutoSuggest}
                onSave={handleSave}
                onOpenAbout={() => setIsAboutOpen(true)}
                onRun={() => executeCode()}
                isRunning={isRunning}
                isSidebarOpen={isSidebarOpen}
                onToggleSidebar={() => setIsSidebarOpen((prev) => !prev)}
                isSplitScreen={isSplitScreen}
                onToggleSplitScreen={setIsSplitScreen}
                isDark={isDark}
                onToggleTheme={() => setIsDark((prev) => !prev)}
            />

            {/* Storage Warning / Overload Protection Banner */}
            {storageWarning && (
                <div
                    role="alert"
                    style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '12px',
                        padding: '8px 16px',
                        fontSize: '12px',
                        fontWeight: 500,
                        backgroundColor: storageWarning.level === 'full' ? 'rgba(239, 68, 68, 0.16)' : 'rgba(245, 158, 11, 0.16)',
                        borderBottom: `1px solid ${storageWarning.level === 'full' ? 'var(--accent-red, #ef4444)' : 'var(--accent-amber, #f59e0b)'}`,
                        color: 'var(--text-primary)',
                        flexShrink: 0,
                        zIndex: 15
                    }}
                >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                        <AlertTriangle
                            className="w-4 h-4 flex-shrink-0"
                            style={{ color: storageWarning.level === 'full' ? 'var(--accent-red, #ef4444)' : 'var(--accent-amber, #f59e0b)' }}
                        />
                        <span>{storageWarning.message}</span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                        <button
                            onClick={handleClearLocalStorage}
                            style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '6px',
                                padding: '4px 10px',
                                borderRadius: '0.375rem',
                                fontSize: '11px',
                                fontWeight: 600,
                                backgroundColor: 'var(--accent-red, #ef4444)',
                                color: '#ffffff',
                                cursor: 'pointer',
                                border: 'none'
                            }}
                        >
                            <Trash2 className="w-3 h-3" />
                            <span>Clear Local Storage</span>
                        </button>
                        {storageWarning.level === 'warning' && (
                            <button
                                onClick={() => setStorageWarning(null)}
                                className="btn-icon"
                                title="Dismiss warning"
                            >
                                <X className="w-3.5 h-3.5" />
                            </button>
                        )}
                    </div>
                </div>
            )}

            {/* Main Workspace Body */}
            <div className="flex-1 flex flex-col md:flex-row min-h-0 overflow-hidden">
                {/* Left Tasks Sidebar */}
                <Sidebar
                    isOpen={isSidebarOpen}
                    tasks={tasks}
                    activeTaskId={activeTaskId}
                    onSelectTask={handleSelectTask}
                    onUpdateTasks={setTasks}
                />

                {/* Right Workspace */}
                <main className="flex-1 flex min-h-0 min-w-0" style={{ backgroundColor: 'var(--bg-app)' }}>
                    {isSplitScreen ? (
                        <>
                            {/* Split Left: Editor */}
                            <div className="flex-1 flex flex-col min-h-0 min-w-0 split-divider">
                                <EditorPanel
                                    code={code}
                                    language={language}
                                    autoSuggest={autoSuggest}
                                    onChange={handleCodeChange}
                                    onRun={() => executeCode()}
                                    isDark={isDark}
                                />
                            </div>

                            {/* Split Right: Output Panel */}
                            <div className="flex-1 flex flex-col min-h-0 min-w-0 panel-output">
                                {/* Output Header */}
                                <div className="panel-header h-9 px-3 flex items-center justify-between flex-shrink-0 select-none">
                                    <div className="flex items-center gap-2">
                                        <span className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
                                            Output
                                        </span>
                                        {isRunning && (
                                            <span className="inline-flex items-center gap-1 text-[10px] font-mono animate-pulse" style={{ color: 'var(--accent-amber)' }}>
                                                <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: 'var(--accent-amber)' }}></span>
                                                running
                                            </span>
                                        )}
                                    </div>
                                    <button
                                        onClick={() => setTerminalEntries([])}
                                        className="btn-icon"
                                        title="Clear output"
                                    >
                                        <Trash2 className="w-3.5 h-3.5" />
                                    </button>
                                </div>
                                {/* Output Body — reuses same component as bottom panel */}
                                <OutputContent
                                    entries={terminalEntries}
                                    isRunning={isRunning}
                                    scrollRef={splitOutputRef}
                                />
                            </div>
                        </>
                    ) : (
                        /* Normal layout: Editor stacked above Terminal */
                        <div className="flex-1 flex flex-col min-h-0 min-w-0">
                            <EditorPanel
                                code={code}
                                language={language}
                                autoSuggest={autoSuggest}
                                onChange={handleCodeChange}
                                onRun={() => executeCode()}
                                isDark={isDark}
                            />

                            <TerminalPanel
                                entries={terminalEntries}
                                onClear={() => setTerminalEntries([])}
                                isRunning={isRunning}
                                isCollapsed={isTerminalCollapsed}
                                onToggleCollapse={() => setIsTerminalCollapsed((prev) => !prev)}
                            />
                        </div>
                    )}
                </main>
            </div>

            {/* Developer Story & Details Modal */}
            <AboutModal
                isOpen={isAboutOpen}
                onClose={() => setIsAboutOpen(false)}
            />
        </div>
    );
};

