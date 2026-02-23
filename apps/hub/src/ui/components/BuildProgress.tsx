import React, { useEffect, useState } from 'react';
import { fetchBuildStatus, fetchStageArtifacts, abortIdeaGeneration, retryIdeaGeneration, type BuildStatus, type StageArtifact } from '../../lib/api';
import { Loader2, CheckCircle2, AlertCircle, XCircle, ListChecks, RotateCcw } from 'lucide-react';
import { clsx } from 'clsx';

export function BuildProgress() {
  const [status, setStatus] = useState<BuildStatus | null>(null);
  const [artifacts, setArtifacts] = useState<StageArtifact[]>([]);
  const [artifactOutId, setArtifactOutId] = useState<string | null>(null);
  const [isAborting, setIsAborting] = useState(false);
  const [isRetrying, setIsRetrying] = useState(false);
  const [showStages, setShowStages] = useState(true);

  useEffect(() => {
    let disposed = false;
    let failCount = 0;

    const poll = async () => {
      if (disposed) return;
      try {
        const s = await fetchBuildStatus();
        failCount = 0;
        if (disposed) return;
        setStatus(s);

        if (s.status === 'idle') {
          setArtifactOutId(null);
          setArtifacts([]);
          return;
        }

        const targetOutId = s.outId || s.lastId;
        if (targetOutId) {
          const a = await fetchStageArtifacts(targetOutId);
          if (disposed) return;
          setArtifactOutId(a.outId);
          setArtifacts(a.artifacts || []);
        }
      } catch (_e) {
        failCount += 1;
        // If polling is broken for a while, avoid a forever-stuck "running" UI.
        if (failCount >= 2 && !disposed) {
          setStatus({ status: 'idle' });
          setArtifactOutId(null);
          setArtifacts([]);
        }
      }
    };

    // immediate first poll to reduce stale window
    poll();
    const timer = setInterval(poll, 2000);

    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, []);

  const stageRows = artifacts
    .filter((a) => a.artifactType !== 'pipeline')
    .sort((a, b) => (a.sequence || 0) - (b.sequence || 0));

  const statusTone = (s?: string) => {
    if (!s) return 'text-gray-400';
    if (s === 'success') return 'text-emerald-500';
    if (s === 'failed') return 'text-red-500';
    if (s === 'running') return 'text-blue-500';
    if (s.includes('skip')) return 'text-amber-500';
    return 'text-gray-400';
  };

  const handleAbort = async () => {
    if (status?.status === 'error') {
      // If it's an error, just send abort to reset the status to idle
      try {
        await abortIdeaGeneration();
      } catch (_e) {
        // ignore
      }
      return;
    }

    if (!confirm('Are you sure you want to abort the current generation?')) return;
    setIsAborting(true);
    try {
      await abortIdeaGeneration();
    } catch (e) {
      alert('Abort failed: ' + String(e));
    } finally {
      setIsAborting(false);
    }
  };

  const handleRetry = async () => {
    setIsRetrying(true);
    try {
      await retryIdeaGeneration();
      setStatus((prev) => ({
        ...(prev || { status: 'running' as const }),
        status: 'running',
        stage: 'retrying',
        error: undefined,
      }));
    } catch (e) {
      alert('Retry failed: ' + String(e));
    } finally {
      setIsRetrying(false);
    }
  };

  if (!status || status.status === 'idle') return null;

  return (
    <div className="fixed bottom-6 sm:bottom-8 left-1/2 -translate-x-1/2 z-[3000] animate-in fade-in slide-in-from-bottom-4 duration-300 w-[94%] sm:w-[560px]">
      <div className={clsx(
        "bg-white dark:bg-[#1c1c1e] border shadow-2xl rounded-2xl p-3 sm:p-4 flex gap-3 sm:gap-4 items-center",
        status.status === 'error' ? "border-red-500/50 dark:border-red-900/50 bg-red-50/10" : "border-gray-200 dark:border-[#2c2c2e]"
      )}>
        <div className="relative flex-shrink-0">
           {status.status === 'running' ? (
             <Loader2 className="w-6 h-6 sm:w-8 sm:h-8 text-[var(--primary)] animate-spin" />
           ) : (
             <AlertCircle className="w-6 h-6 sm:w-8 sm:h-8 text-red-500" />
           )}
        </div>
        
        <div className="flex-1 min-w-0">
          <div className="flex justify-between items-center mb-0.5 sm:mb-1">
            <span className={clsx(
              "text-[9px] sm:text-xs font-bold uppercase tracking-wider truncate",
              status.status === 'error' ? "text-red-500" : "text-gray-400"
            )}>
              {status.status === 'error' ? 'Build Error' : (status.stage || 'Generator Active')}
            </span>
            {status.status === 'running' && status.progress !== undefined && (
              <span className="text-[9px] sm:text-[10px] font-mono text-gray-500">{status.progress}%</span>
            )}
          </div>
          <div className="text-xs sm:text-sm font-semibold truncate mb-1.5 sm:mb-2">
            {status.status === 'error' ? (status.error || 'Check server logs') : (status.title || 'Building creative project...')}
          </div>
          {!!artifactOutId && (
            <div className="text-[9px] text-gray-400 mb-1">Run: {artifactOutId}</div>
          )}
          {status.status === 'running' && (
            <progress
              className="oc-progress w-full"
              value={status.progress || 0}
              max={100}
              aria-label="Build progress"
            />
          )}

          {stageRows.length > 0 && (
            <div className="mt-2 border-t border-gray-100 dark:border-gray-800 pt-2">
              <button
                className="w-full flex items-center justify-between text-[10px] font-bold text-gray-500 uppercase tracking-wider"
                onClick={() => setShowStages((v) => !v)}
              >
                <span className="inline-flex items-center gap-1.5"><ListChecks size={12} /> Stage Timeline</span>
                <span>{showStages ? 'Hide' : 'Show'}</span>
              </button>
              {showStages && (
                <div className="mt-2 space-y-1.5 max-h-44 overflow-auto pr-1">
                  {stageRows.map((row) => (
                    <div key={row.file} className="flex items-center justify-between text-[10px]">
                      <div className="min-w-0 flex items-center gap-2">
                        <span className="text-gray-400 font-mono">{String(row.sequence ?? '').padStart(2, '0')}</span>
                        <span className="font-semibold truncate text-gray-600 dark:text-gray-300">{row.stage || row.artifactType || row.file}</span>
                      </div>
                      <span className={clsx('font-bold uppercase tracking-wider', statusTone(row.status))}>{row.status || 'unknown'}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {status.status === 'error' ? (
          <div className="flex items-center gap-2">
            <button
              onClick={handleRetry}
              disabled={isRetrying}
              className="px-2.5 py-1.5 sm:px-3 sm:py-2 rounded-xl bg-red-600 text-white text-[10px] sm:text-xs font-bold uppercase tracking-wider hover:bg-red-700 transition-colors disabled:opacity-60 inline-flex items-center gap-1.5"
              title="Retry build"
            >
              {isRetrying ? <Loader2 size={14} className="animate-spin" /> : <RotateCcw size={14} />}
              <span>Retry</span>
            </button>

            <button
              onClick={handleAbort}
              disabled={isAborting}
              className="p-1.5 sm:p-2 rounded-xl transition-colors disabled:opacity-50 hover:bg-red-100 dark:hover:bg-red-900/40 text-red-600"
              title="Dismiss error"
            >
              {isAborting ? <Loader2 size={16} className="animate-spin" /> : <CheckCircle2 size={16} className="sm:size-[18px]" />}
            </button>
          </div>
        ) : (
          <button 
            onClick={handleAbort}
            disabled={isAborting}
            className="p-1.5 sm:p-2 rounded-xl transition-colors disabled:opacity-50 hover:bg-red-50 dark:hover:bg-red-900/20 text-red-500"
            title="Abort generation"
          >
            {isAborting ? <Loader2 size={16} className="animate-spin" /> : <XCircle size={16} className="sm:size-[18px]" />}
          </button>
        )}
      </div>
    </div>
  );
}
