import { test, expect } from '@playwright/test';

import { JavaScriptExecutor } from '../../packages/pyodide-kernel/src/pyjs/executor';

test('previews typed arrays without iterating their full contents', () => {
  const executor = new JavaScriptExecutor(globalThis);
  const typedArray = new Uint8Array(100);
  Object.defineProperty(typedArray, Symbol.iterator, {
    value: () => {
      throw new Error('The whole typed array was iterated');
    },
  });

  expect(executor.getMimeBundle(typedArray)['text/plain']).toBe(
    'Uint8Array(100) [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ... (100 items)]',
  );
});

test('omits unsafe JSON MIME data while preserving text previews', () => {
  const executor = new JavaScriptExecutor(globalThis);
  const circular: Record<string, unknown> = {};
  circular.self = circular;

  const circularBundle = executor.getMimeBundle(circular);
  expect(circularBundle['application/json']).toBeUndefined();
  expect(circularBundle['text/plain']).toContain('self: {...}');

  const functionBundle = executor.getMimeBundle({ callback: () => 1 });
  expect(functionBundle['application/json']).toEqual({});
  expect(functionBundle['text/plain']).toContain('callback');

  const arrayBundle = executor.getMimeBundle([circular]);
  const mapBundle = executor.getMimeBundle(new Map([['item', circular]]));
  const setBundle = executor.getMimeBundle(new Set([circular]));
  const customBundle = executor.getMimeBundle({
    _toMime: () => ({
      'application/json': circular,
      'text/plain': 'custom preview',
    }),
  });

  for (const bundle of [arrayBundle, mapBundle, setBundle, customBundle]) {
    expect(bundle['application/json']).toBeUndefined();
    expect(bundle['text/plain']).toBeDefined();
  }
  expect(customBundle['text/plain']).toBe('custom preview');
});

test('does not invoke user-defined getters during member completion', () => {
  let getterCalls = 0;
  const globalScope = {
    root: {
      get child() {
        getterCalls++;
        return { member: true };
      },
    },
  };
  const executor = new JavaScriptExecutor(globalScope);

  expect(executor.completeRequest('root.child.', 11).status).toBe('error');
  expect(getterCalls).toBe(0);
});
