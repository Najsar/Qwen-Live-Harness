import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as policy from '../live-state-policy.ts';

function fixture(platform: NodeJS.Platform) {
  const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  const tree = ts.createSourceFile(
    'index.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const names = [
    'hostDeviceCapabilities',
    'sessionRequiresGlobalShortcut',
    'hostReadinessBlocker',
    'isHostReady',
    'toggleLive',
    'stopLive',
    'cancelAudioRetry',
    'stopLocalAudio',
  ];
  const declarations = tree.statements.filter(
    (node) =>
      ts.isFunctionDeclaration(node) &&
      node.name &&
      names.includes(node.name.text),
  );
  assert.equal(declarations.length, names.length);
  const actions: string[] = [];
  const context = {
    ...policy,
    nativeServicesActive: true,
    liveStartPending: false,
    audioRetryPending: false,
    audioError: undefined as string | undefined,
    audioTransportFailed: false,
    audioRetryChecked: false,
    audioRetryTimer: undefined,
    live: {
      v: 1,
      available: true,
      state: 'idle' as 'idle' | 'listening',
      shortcut: 'Command+E',
    },
    connection: { phase: 'ready' },
    permissions: {
      microphone: 'granted',
      camera: 'granted',
      accessibility: 'not_determined',
      screenRecording: 'denied',
    },
    selfChecks: {
      audioInput: true,
      audioOutput: true,
      globalShortcut: false,
      appshot: false,
    },
    visualInput: {
      source: platform === 'linux' ? 'none' : 'screen',
      mode: 'on-demand',
    },
    daemon: { getEpoch: () => 1 },
    startupInteraction: { cancel: () => {} },
    showOverlay: () => {},
    stopLocalVisual: () => {},
    sendRequiredAction: (value: { action: string }) => {
      actions.push(value.action);
      return true;
    },
    writeLiveDiagnostic: () => {},
    retryAudio: () => {},
    captureReadiness: { cancel: () => {} },
    captureReadyEpoch: undefined as number | undefined,
    sendRendererCommand: () => {},
    clearTimeout: () => {},
    process: { platform },
  };
  const api = runInNewContext(
    ts.transpileModule(
      declarations.map((node) => node.getText(tree)).join('\n') +
        '\n({ toggleLive, isHostReady, hostReadinessBlocker });',
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    ).outputText,
    context,
  ) as {
    toggleLive: () => void;
    isHostReady: () => boolean;
    hostReadinessBlocker: () => string | undefined;
  };
  return { api, context, actions };
}

describe('Linux Start/Stop without a working global shortcut', () => {
  it('starts and stops a Linux audio-only call from the overlay control', () => {
    const f = fixture('linux');
    assert.equal(f.api.hostReadinessBlocker(), undefined);
    assert.equal(f.api.isHostReady(), true);
    f.api.toggleLive();
    assert.deepEqual(f.actions, ['toggle']);
    f.context.live.state = 'listening';
    f.api.toggleLive();
    assert.deepEqual(f.actions, ['toggle', 'stop']);
  });

  it('still blocks macOS Start when the required shortcut is missing', () => {
    const f = fixture('darwin');
    f.context.permissions.screenRecording = 'granted';
    f.context.selfChecks.appshot = true;
    assert.equal(f.api.hostReadinessBlocker(), 'global_shortcut');
    assert.equal(f.api.isHostReady(), false);
    f.api.toggleLive();
    assert.deepEqual(f.actions, []);
  });
});
