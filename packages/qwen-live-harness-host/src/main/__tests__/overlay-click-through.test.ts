import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

function fixture(platform: NodeJS.Platform) {
  const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  const tree = ts.createSourceFile(
    'index.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const names = [
    'overlayUsesClickThrough',
    'setOverlayMouseIgnore',
    'syncPointerInteractivity',
  ];
  const declarations = tree.statements.filter(
    (node) =>
      ts.isFunctionDeclaration(node) &&
      node.name &&
      names.includes(node.name.text),
  );
  assert.equal(declarations.length, names.length);
  const ignored: Array<{ ignore: boolean; options?: { forward?: boolean } }> =
    [];
  const overlay = {
    isDestroyed: () => false,
    setIgnoreMouseEvents: (
      ignore: boolean,
      options?: { forward?: boolean },
    ) => {
      ignored.push({ ignore, options });
    },
  };
  const context = {
    overlay,
    overlayDrag: undefined as object | undefined,
    pointerOverInteractive: false,
    pointerInteractive: false,
    process: { platform },
  };
  const api = runInNewContext(
    ts.transpileModule(
      declarations.map((node) => node.getText(tree)).join('\n') +
        '\n({' +
        names.join(',') +
        '});',
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    ).outputText,
    context,
  ) as {
    overlayUsesClickThrough: () => boolean;
    setOverlayMouseIgnore: (window: typeof overlay, ignore: boolean) => void;
    syncPointerInteractivity: () => void;
  };
  return { api, context, ignored };
}

describe('overlay click-through policy', () => {
  it('keeps macOS click-through with mouse-event forwarding', () => {
    const f = fixture('darwin');
    assert.equal(f.api.overlayUsesClickThrough(), true);
    f.api.setOverlayMouseIgnore(f.context.overlay, true);
    f.api.setOverlayMouseIgnore(f.context.overlay, false);
    assert.deepEqual(
      f.ignored.map((entry) => ({
        ignore: entry.ignore,
        forward: entry.options?.forward,
      })),
      [
        { ignore: true, forward: true },
        { ignore: false, forward: true },
      ],
    );
  });

  it('keeps the Linux overlay interactive without click-through', () => {
    const f = fixture('linux');
    assert.equal(f.api.overlayUsesClickThrough(), false);
    f.api.setOverlayMouseIgnore(f.context.overlay, true);
    f.context.pointerInteractive = true;
    f.context.pointerOverInteractive = false;
    f.api.syncPointerInteractivity();
    assert.deepEqual(
      f.ignored.map((entry) => entry.ignore),
      [false, false],
    );
    assert.equal(
      f.ignored.every((entry) => entry.options === undefined),
      true,
    );
  });
});
