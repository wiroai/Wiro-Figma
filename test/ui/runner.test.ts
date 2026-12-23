import { h } from 'preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { McpClient } from '../../src/ui/mcp';
import { Ctx, totalCost, useRunner, type AppContext, type Runner } from '../../src/ui/state';
import type { TaskResult } from '../../src/ui/types';
import { WiroApi } from '../../src/ui/wiro';
import { draw } from './fake-page';

// The runner against a small Wiro AI: the list price of every run is $0.04,
// and the $0.02 it was charged comes with the third read after it ended.

function startRunner(endsAtOnce: string[]) {
  const reads: Record<string, number> = {};
  const removed: string[] = [];
  const task = (state: TaskResult['state'], token: string, chargedUsd?: number) => ({
    structured: { state, task: { token, costUsd: 0.04, chargedUsd }, outputs: [] },
    text: '',
    isError: false,
  });
  const mcp = {
    callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
      const token = String(args.tasktoken ?? args.model);
      if (name === 'run_model') return Promise.resolve(task('submitted', token));
      if (name === 'wait_for_task' && endsAtOnce.includes(token)) return Promise.resolve(task('completed', token));
      if (name === 'wait_for_task') {
        // Still going, as far as this wait knows, until Cancel ends it.
        return new Promise((_, reject) =>
          signal!.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError'))),
        );
      }
      if (name === 'kill_task') return Promise.resolve({ text: 'This task has already ended.', isError: true });
      reads[token] = (reads[token] ?? 0) + 1;
      return Promise.resolve(task('completed', token, reads[token]! > 2 ? 0.02 : undefined));
    },
  } as unknown as McpClient;
  const app = {
    services: { api: new WiroApi(mcp, () => new Promise((resolve) => setTimeout(resolve, 5))) },
    setBusy: () => undefined,
    addPending: () => undefined,
    removePending: (token: string) => removed.push(token),
  } as unknown as AppContext;
  let runner: Runner;
  function Probe() {
    runner = useRunner();
    return null;
  }
  draw(h(Ctx.Provider, { value: app, children: h(Probe, null) }));
  return { runner: () => runner, removed };
}

describe('Cancel', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads the charge of a run that had just ended, and of the ones that ended before it', async () => {
    const { runner, removed } = startRunner(['a/first']);
    const jobs = ['a/first', 'a/second'].map((model) => ({ model, params: {}, prompt: 'p' }));
    const ended = runner().execute(jobs, true);
    await vi.waitFor(() => expect(runner().state).toMatchObject({ canCancel: true }));
    runner().cancel();
    const outcomes = await ended;
    expect(outcomes.map((outcome) => outcome.result?.task.chargedUsd)).toEqual([0.02, 0.02]);
    expect(totalCost(outcomes)).toBe(0.04);
    expect(removed.sort()).toEqual(['a/first', 'a/second']);
  });

  it('does not wait for a charge when the model has no discount', async () => {
    const { runner, removed } = startRunner([]);
    const ended = runner().execute([{ model: 'a/b', params: {}, prompt: 'p' }], false);
    await vi.waitFor(() => expect(runner().state).toMatchObject({ canCancel: true }));
    runner().cancel();
    expect((await ended)[0]!.result!.task).toEqual({ token: 'a/b', costUsd: 0.04, chargedUsd: undefined });
    expect(removed).toEqual(['a/b']);
  });
});
