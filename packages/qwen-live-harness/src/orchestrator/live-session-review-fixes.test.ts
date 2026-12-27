/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { BackendRegistry } from '../adaptor/registry.js';
import { DEFAULT_PROACTIVE_CONFIG } from '../config.js';
import type { LiveVisualCapture } from '../host/qwen-live-harness-host-coordinator.js';
import type { LiveState, LiveVisualInput } from '../host/types.js';
import type { SessionLog } from '../log/session-log.js';
import type {
  ProactiveSchedulerControl,
  ProactiveSchedulerOptions,
} from '../proactive/scheduler.js';
import type { openQwenRealtimeSession } from '../realtime/realtime-session.js';
import { openRealtimeSession } from '../realtime/providers/registry.js';
import { LiveSession } from './live-session.js';

vi.mock('../realtime/providers/registry.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../realtime/providers/registry.js')>();
  return {
    ...actual,
    openRealtimeSession: vi.fn(async () => createFakeRealtime()),
  };
});

const TEST_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
const SCREEN_INPUT: LiveVisualInput = {
  source: 'screen',
  mode: 'on-demand',
  fps: 1,
  liveWidth: 1280,
  liveHeight: 720,
};
const NONE_INPUT: LiveVisualInput = { ...SCREEN_INPUT, source: 'none' };

function createFakeRealtime() {
  return {
    callEpoch: 1,
    closed: new Promise(() => {}),
    configure: vi.fn(() => true),
    pushAudio: vi.fn(() => true),
    setInputMuted: vi.fn(),
    pushImage: vi.fn(() => true),
    commitInputAudio: vi.fn(() => true),
    clearInputAudio: vi.fn(() => true),
    cancelResponse: vi.fn(() => true),
    submitFunctionOutput: vi.fn(() => true),
    sendBackendContext: vi.fn(() => true),
    speakToUser: vi.fn(() => true),
    close: vi.fn(),
  };
}

function createFakeHost(capture: LiveVisualCapture) {
  return {
    setOutputMuted: vi.fn(),
    setInputMuted: vi.fn(),
    isInputMuted: vi.fn(() => false),
    setCallState: vi.fn(
      (
        _epoch: number,
        _state: Exclude<LiveState, 'unavailable' | 'idle'>,
      ): boolean => true,
    ),
    setCoordinator: vi.fn(() => true),
    sendOutputAudio: vi.fn(() => true),
    finishOutputAudio: vi.fn(),
    isOutputMuted: vi.fn(() => false),
    clearOutput: vi.fn(),
    setCaption: vi.fn(() => true),
    setStatusText: vi.fn(() => true),
    failCall: vi.fn(() => true),
    captureVisualContext: vi.fn(async () => capture),
  };
}

async function startReviewSession(options: {
  visualInput: LiveVisualInput;
  provider?: 'dashscope';
  injectOpener?: boolean;
  proactive?: boolean;
}) {
  const host = createFakeHost({
    source: 'screen',
    image: TEST_JPEG,
    width: 1280,
    height: 720,
  });
  const injected = vi.fn(async () => createFakeRealtime());
  let schedulerOptions: ProactiveSchedulerOptions | undefined;
  const session = new LiveSession({
    host,
    registry: new BackendRegistry([]),
    realtime: {
      ...(options.provider ? { provider: options.provider } : {}),
      endpoint: 'wss://realtime.example.test',
      model: 'test',
    },
    log: { write: vi.fn(), close: async () => {} } as unknown as SessionLog,
    notificationSpeech: async () => {
      throw new Error('Synthetic notification speech unavailable.');
    },
    analyzeRealtimeImage: () => new Promise(() => {}),
    ...(options.injectOpener
      ? {
          openRealtime: injected as unknown as typeof openQwenRealtimeSession,
        }
      : {}),
    ...(options.proactive
      ? {
          proactive: DEFAULT_PROACTIVE_CONFIG,
          createProactiveScheduler: (
            schedulerOptionsArg: ProactiveSchedulerOptions,
          ): ProactiveSchedulerControl => {
            schedulerOptions = schedulerOptionsArg;
            return {
              feedAudio: vi.fn(),
              feedImage: vi.fn(),
              resetVisualSource: vi.fn(),
              dispose: vi.fn(),
            } as unknown as ProactiveSchedulerControl;
          },
        }
      : {}),
  });
  await session.start({
    epoch: 1,
    callId: 'call-1',
    mode: 'new',
    visualInput: options.visualInput,
  });
  return { session, host, injected, schedulerOptions: () => schedulerOptions };
}

describe('LiveSession review fixes', () => {
  it('forwards the configured realtime provider into the production factory', async () => {
    vi.mocked(openRealtimeSession).mockClear();
    const { session } = await startReviewSession({
      visualInput: SCREEN_INPUT,
      provider: 'dashscope',
    });
    expect(vi.mocked(openRealtimeSession).mock.calls[0]?.[0]).toBe('dashscope');
    expect(vi.mocked(openRealtimeSession).mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ model: 'test' }),
    );
    session.dispose();
  });

  it('keeps an injected test opener and defaults a missing provider to DashScope', async () => {
    vi.mocked(openRealtimeSession).mockClear();
    const injected = await startReviewSession({
      visualInput: SCREEN_INPUT,
      injectOpener: true,
    });
    expect(injected.injected).toHaveBeenCalledOnce();
    expect(openRealtimeSession).not.toHaveBeenCalled();
    injected.session.dispose();

    const { session } = await startReviewSession({
      visualInput: SCREEN_INPUT,
    });
    expect(vi.mocked(openRealtimeSession).mock.calls[0]?.[0]).toBe('dashscope');
    session.dispose();
  });

  it('skips proactive visual capture while the effective source is none', async () => {
    const none = await startReviewSession({
      visualInput: NONE_INPUT,
      injectOpener: true,
      proactive: true,
    });
    await expect(none.schedulerOptions()?.captureVision?.()).resolves.toBe(
      undefined,
    );
    expect(none.host.captureVisualContext).not.toHaveBeenCalled();
    none.session.setVisualSettings({
      epoch: 1,
      callId: 'call-1',
      visualInput: SCREEN_INPUT,
    });
    await expect(none.schedulerOptions()?.captureVision?.()).resolves.toBe(
      TEST_JPEG,
    );
    expect(none.host.captureVisualContext).toHaveBeenCalledOnce();
    none.session.setVisualSettings({
      epoch: 1,
      callId: 'call-1',
      visualInput: NONE_INPUT,
    });
    none.host.captureVisualContext.mockClear();
    await expect(none.schedulerOptions()?.captureVision?.()).resolves.toBe(
      undefined,
    );
    expect(none.host.captureVisualContext).not.toHaveBeenCalled();
    none.session.dispose();
  });
});
