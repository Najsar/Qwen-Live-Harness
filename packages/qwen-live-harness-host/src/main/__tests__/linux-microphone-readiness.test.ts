import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { liveMessage } from 'qwen-live-harness/i18n';
import * as policy from '../live-state-policy.ts';

type PermissionState = 'granted' | 'denied' | 'not_determined' | 'restricted';
type Handler = (...args: unknown[]) => unknown;
type Timer = {
  callback: () => void;
  delay: number;
  cancelled: boolean;
  interval: boolean;
  unref: () => void;
};

function fixture(mediaStatus = 'unknown') {
  const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  const tree = ts.createSourceFile(
    'index.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const names = new Set([
    'handleAudioFailure',
    'failRecoverableAudio',
    'cancelAudioRetry',
    'retryAudio',
    'finishAudioRetryIfReady',
    'stopLive',
    'stopLocalAudio',
    'registerIpc',
    'scheduleReadinessReconnect',
    'hostDeviceCapabilities',
    'sessionRequiresGlobalShortcut',
    'hostReadinessBlocker',
    'failClosedForReadinessLoss',
    'isHostReady',
    'microphonePermission',
    'cameraPermission',
    'beginMediaPermissionMonitor',
    'activateNativeServices',
  ]);
  const declarations = tree.statements.filter(
    (node) =>
      ts.isFunctionDeclaration(node) && node.name && names.has(node.name.text),
  );
  assert.equal(declarations.length, names.size);
  const handlers = new Map<string, Handler>();
  const commands: string[] = [];
  const actions: string[] = [];
  const timers: Timer[] = [];
  const media = { microphone: mediaStatus, camera: 'unknown' };
  const context = {
    ...policy,
    liveMessage,
    quitting: false,
    rendererEventsEnabled: true,
    audioError: undefined as string | undefined,
    audioTransportFailed: false,
    audioRetryPending: false,
    audioRetryChecked: false,
    audioRetryTimer: undefined,
    captureReadyEpoch: undefined as number | undefined,
    liveStartPending: false,
    live: { state: 'idle', available: false, inputMuted: false },
    connection: { phase: 'ready' },
    visualInput: {
      source: 'none' as const,
      mode: 'on-demand' as const,
    },
    daemon: {
      getEpoch: () => 7,
      reconnectNow: () => actions.push('reconnect'),
    },
    startupInteraction: { cancel: () => {} },
    captureReadiness: { cancel: () => {} },
    isTrustedSender: () => true,
    publishState: () => {},
    showOverlay: () => {},
    stopLocalVisual: () => {},
    sendRendererCommand: (name: string) => {
      commands.push(name);
    },
    sendRequiredAction: (value: { action: string }) => {
      actions.push(value.action);
      return true;
    },
    isActiveLiveCall: policy.isActiveLiveCall,
    writeLiveDiagnostic: () => {},
    hostDiagnosticErrorName: (error: unknown) =>
      error instanceof Error ? error.name : 'Error',
    systemPreferences: {
      getMediaAccessStatus: (permission: string) =>
        permission === 'microphone' ? media.microphone : media.camera,
      askForMediaAccess: async () => false,
    },
    shell: { openExternal: async () => undefined },
    appshotReadiness: { start() {}, stop() {}, refresh() {} },
    pendingVisualSourceChange: undefined,
    syncVisualCapture: () => {},
    applyPendingVisualSourceChange: () => {},
    setTimeout: (callback: () => void, delay: number) => {
      const timer: Timer = {
        callback,
        delay,
        cancelled: false,
        interval: false,
        unref() {},
      };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (timer: Timer) => {
      timer.cancelled = true;
    },
    setInterval: (callback: () => void, delay: number) => {
      const timer: Timer = {
        callback,
        delay,
        cancelled: false,
        interval: true,
        unref() {},
      };
      timers.push(timer);
      return timer;
    },
    clearInterval: (timer: Timer) => {
      timer.cancelled = true;
    },
    ipcMain: {
      handle: (name: string, handler: Handler) => handlers.set(name, handler),
      on: (name: string, handler: Handler) => handlers.set(name, handler),
    },
    READINESS_RECONNECT_DEBOUNCE_MS: 2500,
    process: { platform: 'linux' as NodeJS.Platform },
  };
  const script = `
let nativeServicesActive = false;
let nativeServiceGeneration = 0;
let quitState;
let readinessReconnectTimer;
let readinessReconnectReason;
let mediaPermissionTimer;
const permissions = {
  microphone: 'not_determined',
  camera: 'not_determined',
  accessibility: 'not_determined',
  screenRecording: 'not_determined',
};
const selfChecks = {
  audioInput: false,
  audioOutput: false,
  globalShortcut: false,
  appshot: false,
};
${declarations.map((node) => node.getText(tree)).join('\n')}
registerIpc();
({
  activateNativeServices,
  beginMediaPermissionMonitor,
  hostReadinessBlocker,
  isHostReady,
  scheduleReadinessReconnect,
  getReadiness: () => ({
    permissions: { ...permissions },
    selfChecks: { ...selfChecks },
  }),
});
`;
  const controls = runInNewContext(
    ts.transpileModule(script, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText,
    context,
  ) as {
    activateNativeServices: () => void;
    beginMediaPermissionMonitor: () => void;
    hostReadinessBlocker: () => string | undefined;
    isHostReady: () => boolean;
    scheduleReadinessReconnect: () => void;
    getReadiness: () => {
      permissions: { microphone: PermissionState };
      selfChecks: { audioInput: boolean; audioOutput: boolean };
    };
  };
  controls.activateNativeServices();
  return {
    context,
    controls,
    commands,
    actions,
    timers,
    handlers,
    media,
    flushReconnect() {
      for (const timer of timers.filter(
        (value) => !value.cancelled && !value.interval && value.delay === 2500,
      )) {
        timer.cancelled = true;
        timer.callback();
      }
    },
    tickMonitor() {
      const monitor = timers.find(
        (value) => !value.cancelled && value.interval && value.delay === 2000,
      );
      assert(monitor);
      monitor.callback();
    },
  };
}

describe('Linux microphone readiness synchronization', () => {
  it('starts with microphone not_determined and stays unavailable before audio validates', () => {
    const f = fixture();
    const readiness = f.controls.getReadiness();
    assert.equal(readiness.permissions.microphone, 'not_determined');
    assert.equal(readiness.selfChecks.audioInput, false);
    assert.equal(f.controls.hostReadinessBlocker(), 'microphone_permission');
    assert.equal(f.controls.isHostReady(), false);
    assert(f.commands.includes('live:audio:initialize'));
  });

  it('grants Linux microphone after successful audio validation and reconnects the daemon', () => {
    const f = fixture();
    f.handlers.get('live:audio:self-check')!(
      {},
      { audioInput: true, audioOutput: true },
    );
    const readiness = f.controls.getReadiness();
    assert.equal(readiness.permissions.microphone, 'granted');
    assert.equal(readiness.selfChecks.audioInput, true);
    assert.equal(readiness.selfChecks.audioOutput, true);
    assert.equal(f.controls.hostReadinessBlocker(), undefined);
    assert.equal(f.controls.isHostReady(), true);
    f.flushReconnect();
    assert(f.actions.includes('reconnect'));
  });

  it('reconnects after a permission-only Allow without treating the Host as call-ready', async () => {
    const f = fixture();
    await f.handlers.get('live:request-permission')!({}, 'microphone');
    const readiness = f.controls.getReadiness();
    assert.equal(readiness.permissions.microphone, 'granted');
    assert.equal(readiness.selfChecks.audioInput, false);
    assert.equal(f.controls.hostReadinessBlocker(), 'audio_input');
    assert.equal(f.controls.isHostReady(), false);
    f.flushReconnect();
    assert(f.actions.includes('reconnect'));
  });

  it('does not grant microphone or become ready when audio validation fails', () => {
    const f = fixture();
    f.handlers.get('live:audio:self-check')!(
      {},
      {
        audioInput: false,
        audioOutput: false,
        inputError: 'audio_readiness_failed',
      },
    );
    const readiness = f.controls.getReadiness();
    assert.equal(readiness.permissions.microphone, 'not_determined');
    assert.equal(f.controls.isHostReady(), false);
    assert.notEqual(f.controls.hostReadinessBlocker(), undefined);
  });

  it('fails closed after a later microphone revocation', () => {
    const f = fixture('granted');
    f.handlers.get('live:audio:self-check')!(
      {},
      { audioInput: true, audioOutput: true },
    );
    assert.equal(f.controls.isHostReady(), true);
    f.actions.length = 0;
    f.media.microphone = 'denied';
    f.tickMonitor();
    const readiness = f.controls.getReadiness();
    assert.equal(readiness.permissions.microphone, 'denied');
    assert.equal(readiness.selfChecks.audioInput, false);
    assert.equal(f.controls.hostReadinessBlocker(), 'microphone_permission');
    assert.equal(f.controls.isHostReady(), false);
    f.flushReconnect();
    assert(f.actions.includes('reconnect'));
  });

  it('keeps an Allow grant while Chromium still reports unknown and audio is validating', async () => {
    const f = fixture('unknown');
    await f.handlers.get('live:request-permission')!({}, 'microphone');
    f.tickMonitor();
    assert.equal(f.controls.getReadiness().permissions.microphone, 'granted');
    assert.equal(f.controls.hostReadinessBlocker(), 'audio_input');
    f.handlers.get('live:audio:self-check')!(
      {},
      { audioInput: true, audioOutput: true },
    );
    assert.equal(f.controls.isHostReady(), true);
  });
});
