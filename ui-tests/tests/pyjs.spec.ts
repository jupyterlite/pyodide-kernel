import { test } from '@jupyterlab/galata';

import { expect } from '@playwright/test';

const TIMEOUT = 600000;

test.describe('JavaScript cells', () => {
  test.setTimeout(TIMEOUT);

  test('supports execution, state sharing, output, errors, and existing cells', async ({
    page,
  }, testInfo) => {
    const baseUrl = testInfo.project.use.baseURL;
    if (typeof baseUrl !== 'string') {
      throw new Error('The Galata project must provide a baseURL');
    }
    const playwrightPage = page.page;
    const devtools = await playwrightPage.context().newCDPSession(playwrightPage);
    try {
      await devtools.send('Network.clearBrowserCache');
      await devtools.send('Storage.clearDataForOrigin', {
        origin: new URL(baseUrl).origin,
        storageTypes: 'cache_storage,service_workers',
      });
      await devtools.send('Network.setCacheDisabled', { cacheDisabled: true });
      await page.goto('lab/index.html');
    } finally {
      await devtools.detach();
    }
    const notebookName = await page.notebook.createNew(undefined, {
      kernel: 'python',
    });
    expect(notebookName).not.toBeNull();
    await page.locator('#jp-main-statusbar').getByText('Idle').waitFor();

    const runCell = async (index: number, code: string): Promise<string> => {
      if (index > 0) {
        await page.notebook.addCell('code', code);
      } else {
        await page.notebook.setCell(index, 'code', code);
      }
      await page.notebook.runCell(index, { inplace: true });
      await page.locator('#jp-main-statusbar').getByText('Idle').waitFor();
      return (await (await page.notebook.getCellOutput(index))?.textContent()) ?? '';
    };

    expect(await runCell(0, '%%pyjs\n1 + 1')).toContain('2');
    expect(await runCell(1, '%%pyjs\n1 + 1;')).toBe('');
    expect(await runCell(2, '%%pyjs\nx = 5')).toBe('');

    const declarations =
      '%%pyjs\nconst a = 1; let b; class K {}; function f() { return a }';
    await runCell(3, declarations);
    expect(await runCell(4, '%%pyjs\nnew K(); f() + 1')).toContain('2');
    expect(await runCell(5, declarations)).not.toContain('Error');

    expect(await runCell(6, '%%pyjs\n[\n  ...[1, 2]\n]')).toContain('1');
    expect(
      await runCell(
        7,
        '%%pyjs\nawait new Promise((resolve) => setTimeout(() => resolve(7), 10))',
      ),
    ).toContain('7');

    await runCell(8, 'data = [1, 2]');
    expect(await runCell(9, "%%pyjs\npy.get('data').length")).toContain('2');
    await runCell(10, "%%pyjs\npy.set('y', {k: 1})");
    expect(await runCell(11, "y == {'k': 1}")).toContain('True');
    expect(await runCell(12, 'import js; js.a == 1')).toContain('True');

    const consoleOutput = await runCell(
      13,
      "%%pyjs\nconsole.log('hi'); console.error('bad')",
    );
    expect(consoleOutput).toContain('hi');
    expect(consoleOutput).toContain('bad');
    expect(
      await runCell(14, "%%pyjs\npy.display({_toHtml: () => '<b>B</b>'})"),
    ).toContain('B');

    const runtimeError = await runCell(15, '%%pyjs\nnull.x');
    expect(runtimeError).toContain('TypeError');
    expect(runtimeError).toContain('line 2');
    const syntaxError = await runCell(16, '%%pyjs\nconst = 1');
    expect(syntaxError).toContain('SyntaxError');
    expect(syntaxError).toContain('line 2');

    const shadowWarning = await runCell(
      17,
      '%%pyjs\nconst postMessage = 1; postMessage',
    );
    expect(shadowWarning).toContain('1');
    expect(shadowWarning).toContain('shadows a worker global');
    expect(await runCell(18, 'print("ok")')).toContain('ok');
    expect(await runCell(19, '%pip install packaging')).not.toContain('ERROR');
    expect(await runCell(20, '%%js\nconsole.log("legacy js")')).not.toContain('Error');

    const siteOrigin = await page.evaluate(() => window.location.origin);
    const moduleUrl = new URL('/files/pyjs-import-fixture.mjs', siteOrigin).href;
    const sideEffectUrl = new URL('/files/pyjs-side-effect-fixture.mjs', siteOrigin)
      .href;
    const namedAndDefaultImport =
      `%%pyjs\nimport defaultValue, { value as importedValue } from '${moduleUrl}';\n` +
      'defaultValue + importedValue';
    expect(await runCell(21, namedAndDefaultImport)).toContain('42');
    expect(await runCell(22, '%%pyjs\nimportedValue + defaultValue')).toContain('42');
    expect(
      await runCell(
        23,
        `%%pyjs\nimport * as importedModule from '${moduleUrl}';\n` +
          'importedModule.value + importedModule.default',
      ),
    ).toContain('42');
    expect(
      await runCell(24, `%%pyjs\nimport '${sideEffectUrl}';\npyjsImportSideEffect`),
    ).toContain('42');

    // A parenthesized last expression is returned, not turned into invalid code.
    expect(await runCell(25, '%%pyjs\n(1, 2)')).toContain('2');
    // Python objects returned from a cell keep their identity and type.
    // Single line: CodeMirror auto-indents multi-line input, which would nest the assignment.
    await runCell(26, "opaque_value = type('OpaqueValue', (), {})()");
    const opaqueOutput = await runCell(27, "%%pyjs\npy.proxy('opaque_value')");
    expect(opaqueOutput).toContain('OpaqueValue');
    expect(opaqueOutput).not.toContain('AttributeError');
    expect(await runCell(28, "%%pyjs\npy.proxy('data')")).toContain('[1, 2]');
    const typedArrayOutput = await runCell(
      29,
      '%%pyjs\nnew Float64Array([1.1, 2.2, 3.3, 4.4, 5.5])',
    );
    expect(typedArrayOutput).not.toContain("Can't clean for JSON");
    expect(typedArrayOutput).toContain('1.1, 2.2, 3.3, 4.4, 5.5');

    // A guarded name keeps only its own declarator local; the others persist.
    expect(await runCell(30, '%%pyjs\nlet keptValue = 40, postMessage = 2')).toContain(
      'shadows a worker global',
    );
    expect(await runCell(31, '%%pyjs\nkeptValue + 2')).toContain('42');

    expect(await runCell(32, 'PYJS_MAGIC')).toContain('%%pyjs');
    await runCell(33, "PYJS_MAGIC = '%%customjs'");
    expect(await runCell(34, '%%customjs\n2 + 3')).toContain('5');
    expect(await runCell(35, '%%pyjs\n2 + 3')).toContain('%%customjs');
    await runCell(36, "PYJS_MAGIC = '%%pyjs'");
    expect(await runCell(37, '%%pyjs\n2 + 3')).toContain('5');

    expect(
      await runCell(
        38,
        "%%pyjs\npy.set('nan_value', NaN); Number.isNaN(py.get('nan_value'))",
      ),
    ).toContain('true');
    const unsafeDisplay = await runCell(
      39,
      '%%pyjs\nconst circular = {}; circular.self = circular; py.display(circular)',
    );
    expect(unsafeDisplay).toContain('self: {...}');
    expect(unsafeDisplay).not.toContain("Can't clean for JSON");
  });

  test('supports a runtime-configurable JavaScript magic', async ({ page }) => {
    await page.goto('lab/index.html');
    const notebookName = await page.notebook.createNew(undefined, {
      kernel: 'python',
    });
    expect(notebookName).not.toBeNull();
    await page.locator('#jp-main-statusbar').getByText('Idle').waitFor();

    const runCell = async (index: number, code: string): Promise<string> => {
      if (index > 0) {
        await page.notebook.addCell('code', code);
      } else {
        await page.notebook.setCell(index, 'code', code);
      }
      await page.notebook.runCell(index, { inplace: true });
      await page.locator('#jp-main-statusbar').getByText('Idle').waitFor();
      return (await (await page.notebook.getCellOutput(index))?.textContent()) ?? '';
    };

    expect(await runCell(0, 'PYJS_MAGIC')).toContain('%%pyjs');
    await runCell(1, "PYJS_MAGIC = '%%customjs'");
    expect(await runCell(2, '%%customjs\n2 + 3')).toContain('5');
    expect(await runCell(3, '%%pyjs\n2 + 3')).toContain('%%customjs');
    await runCell(4, "PYJS_MAGIC = '%%pyjs'");
    expect(await runCell(5, '%%pyjs\n2 + 3')).toContain('5');
  });
});
