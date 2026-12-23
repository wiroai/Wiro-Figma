import { h } from 'preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearCredentials,
  loadState,
  saveCredentials,
  savePending,
  saveRecent,
  STORAGE_KEYS,
} from '../../src/main/storage';
import type { Credentials, MainToUi, UiToMain } from '../../src/shared/messages';
import { App } from '../../src/ui/app';
import type { Bridge } from '../../src/ui/bridge';
import { AuthError, type McpClient } from '../../src/ui/mcp';
import { WiroApi } from '../../src/ui/wiro';
import { draw } from './fake-page';

// The whole panel, drawn on a fake page, with Wiro AI and Figma's storage
// played by the test. Account "a" has a discount and "b" has none.

const image = (name: string) => ({
  url: `https://cdn1.wiro.ai/${name}.png`,
  model: 'm/x',
  prompt: `prompt ${name}`,
  createdAt: 1,
});
const run = { tasktoken: 'old-run', model: 'm/x', prompt: 'late', startedAt: Date.now() };

/** Opens the panel for someone who connected key "a" before. */
async function openPanel(kept: { pending?: boolean } = {}) {
  const data = new Map<string, unknown>([
    [STORAGE_KEYS.credentials, { apiKey: 'a' }],
    [STORAGE_KEYS.recent, [image('first')]],
    ...(kept.pending ? [[STORAGE_KEYS.pending, [run]] as [string, unknown]] : []),
  ]);
  const storage = {
    getAsync: async (key: string) => data.get(key),
    setAsync: async (key: string, value: unknown) => void data.set(key, value),
    deleteAsync: async (key: string) => void data.delete(key),
  };
  let listener: (message: MainToUi) => void = () => undefined;
  const main = async (message: UiToMain) => {
    if (message.type === 'ready') {
      listener({ type: 'init', ...(await loadState(storage)), selection: { targets: [], skipped: 0, texts: 0 } });
    }
    if (message.type === 'save-credentials') {
      await saveCredentials(storage, message.credentials);
      const { recent, pending } = await loadState(storage);
      listener({ type: 'kept', recent, pending });
    }
    if (message.type === 'clear-credentials') await clearCredentials(storage);
    if (message.type === 'save-recent') await saveRecent(storage, message.recent);
    if (message.type === 'save-pending') await savePending(storage, message.pending);
  };
  const bridge = {
    send: (message: UiToMain) => void main(message),
    listen: (handler: typeof listener) => {
      listener = handler;
      return () => undefined;
    },
  } as unknown as Bridge;

  let credentials: Credentials | null = null;
  let refused = '';
  let endRun: (() => void) | undefined;
  const wiro: Record<string, (key: string, args: Record<string, unknown>) => unknown> = {
    get_account: () => ({}),
    search_models: () => ({ models: [], nextStart: null }),
    get_model_schema: (key, args) => ({
      model: {
        slug: args.model,
        title: 'X',
        categories: [],
        parameters: [],
        pricing: '$0.04 per run',
        ...(key === 'a' ? { discountPercent: 50 } : {}),
      },
    }),
    get_task: () => ({ state: 'running', task: { token: run.tasktoken }, outputs: [] }),
    wait_for_task: () =>
      new Promise((resolve) => {
        endRun = () =>
          resolve({
            state: 'completed',
            task: { token: run.tasktoken },
            outputs: [{ kind: 'image', mimeType: 'image/png', sizeBytes: 1, url: image('late').url }],
          });
      }),
  };
  const mcp = {
    async callTool(name: string, args: Record<string, unknown>) {
      const key = credentials?.apiKey;
      if (!key || key === refused) throw new AuthError();
      return { structured: await wiro[name]!(key, args), text: '', isError: false };
    },
  } as unknown as McpClient;
  const page = draw(
    h(App, {
      services: { bridge, api: new WiroApi(mcp), setCredentials: (next) => void (credentials = next) },
    }),
  );
  await vi.waitFor(() => expect(page.text()).toContain('50% off'));
  expect(page.images()).toContain(image('first').url);
  return {
    page,
    data,
    refuse: (key: string) => (refused = key),
    endRun: () => endRun!(),
    async disconnect() {
      page.click('Settings');
      await vi.waitFor(() => page.click('Disconnect this key'));
      await vi.waitFor(() => expect(page.text()).toContain('Connect Wiro AI'));
    },
    async connect(key: string) {
      page.type('api-key', key);
      await vi.waitFor(() => expect(page.disabled('Connect')).toBe(false));
      page.click('Connect');
      await vi.waitFor(() => expect(page.text()).toContain('$0.0'));
    },
  };
}

describe('connecting another key', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('leaves nothing of the account whose key was refused', async () => {
    const panel = await openPanel();
    panel.refuse('a');
    // Any call with the refused key opens Connect again: here, the settings of the Text tab's model.
    panel.page.click('Text');
    await vi.waitFor(() => expect(panel.page.text()).toContain('Connect Wiro AI'));
    await panel.connect('b');
    panel.page.click('Create');
    await vi.waitFor(() => expect(panel.page.text()).toContain('Adds a new rectangleFillFit$0.04 per run'));
    expect(panel.page.text()).not.toContain('50% off');
    expect(panel.page.images()).not.toContain(image('first').url);
    expect(panel.data.has(STORAGE_KEYS.recent)).toBe(false);
  });

  it('brings the recent images back when the same key connects again', async () => {
    const panel = await openPanel();
    await panel.disconnect();
    await panel.connect('a');
    await vi.waitFor(() => expect(panel.page.images()).toContain(image('first').url));
    await panel.disconnect();
    await panel.connect('b');
    expect(panel.page.images()).not.toContain(image('first').url);
    expect(panel.data.has(STORAGE_KEYS.recent)).toBe(false);
  });

  it('keeps a run of the last account that ends later out of the new one', async () => {
    const panel = await openPanel({ pending: true });
    await vi.waitFor(() => expect(panel.page.text()).toContain('Finishing a run from last time'));
    await panel.disconnect();
    await panel.connect('b');
    expect(panel.page.text()).not.toContain('from last time');
    panel.endRun();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(panel.page.images()).not.toContain(image('late').url);
    expect(panel.data.has(STORAGE_KEYS.recent)).toBe(false);
    expect(panel.data.has(STORAGE_KEYS.pending)).toBe(false);
  });
});
