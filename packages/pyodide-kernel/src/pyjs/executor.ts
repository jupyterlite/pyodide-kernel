// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.
// Ported from jupyterlite/javascript-kernel at 87b95a66ed161d4bcfaba77a2a7ee818e956612a.

import { parseScript } from 'meriyah';

import type { IMimeBundle } from '@jupyterlab/nbformat';

export interface IAsyncCodeResult {
  asyncFunction: () => Promise<unknown>;
  withReturn: boolean;
  shadowedGlobals: string[];
}

export interface ICompletionResult {
  matches: string[];
  cursorStart: number;
  cursorEnd: number;
  status: 'ok' | 'error';
}

function isTypedArray(
  value: unknown,
): value is ArrayBufferView & ArrayLike<number | bigint> {
  return ArrayBuffer.isView(value) && 'length' in value;
}

// An identifier followed by optional `.identifier` segments, ending the text
// before a completion dot. Anything else (calls, indexing) is not resolved.
const MEMBER_CHAIN_PATTERN = /(?:^|[^\w$.])([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)$/;

export class JavaScriptExecutor {
  constructor(private readonly _globalScope: Record<string, any>) {}

  snapshotGlobals(): void {
    let scope: object | null = this._globalScope;
    while (scope) {
      for (const name of Object.getOwnPropertyNames(scope)) {
        this._protectedGlobals.add(name);
      }
      scope = Object.getPrototypeOf(scope);
    }
    this._protectedGlobals.add('py');
  }

  makeAsyncFromCode(code: string): IAsyncCodeResult {
    if (code.length === 0) {
      return {
        asyncFunction: async () => undefined,
        withReturn: false,
        shadowedGlobals: [],
      };
    }

    const ast = parseScript(code, { ranges: true, module: true });
    const { withReturn, modifiedUserCode, extraReturnCode } = this._handleLastStatement(
      code,
      ast,
    );
    const {
      modifiedUserCode: finalCode,
      codeAddToGlobalScope,
      hoistedCode,
      shadowedGlobals,
    } = this._rewriteTopLevelStatements(modifiedUserCode, ast);
    const combinedCode = `;${hoistedCode}\n      ${finalCode}\n      ${codeAddToGlobalScope}\n      ${extraReturnCode}\n    `;
    const factory = this._createScopedFunction(
      `return async function() {\n        ${combinedCode}\n      };`,
    ) as () => () => Promise<unknown>;

    return {
      asyncFunction: factory.call(this._globalScope),
      withReturn,
      shadowedGlobals,
    };
  }

  getMimeBundle(value: any): IMimeBundle {
    const bundle = this._getMimeBundle(value);
    if ('application/json' in bundle) {
      try {
        const serialized = JSON.stringify(bundle['application/json']);
        if (serialized === undefined) {
          delete bundle['application/json'];
        } else {
          bundle['application/json'] = JSON.parse(serialized);
        }
      } catch {
        delete bundle['application/json'];
      }
    }
    return bundle;
  }

  private _getMimeBundle(value: any): IMimeBundle {
    if (value === null) {
      return { 'text/plain': 'null' };
    }
    if (value === undefined) {
      return { 'text/plain': 'undefined' };
    }
    if (typeof value === 'object') {
      const custom = this._getCustomMimeBundle(value);
      if (custom) {
        return custom;
      }
    }
    if (typeof value === 'string') {
      const text = value.trim();
      if (
        /^<(?:[a-zA-Z][\w-]*[\s/>]|!(?:DOCTYPE|--))/.test(text) &&
        text.endsWith('>')
      ) {
        return { 'text/html': value, 'text/plain': value };
      }
      return { 'text/plain': `'${value}'` };
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
      return { 'text/plain': String(value) };
    }
    if (typeof value === 'bigint' || typeof value === 'symbol') {
      return { 'text/plain': String(value) };
    }
    if (typeof value === 'function') {
      return {
        'text/plain': `[Function: ${value.name || 'anonymous'}]`,
        'text/html': `<pre style="margin:0"><code>${this._escapeHtml(value.toString())}</code></pre>`,
      };
    }
    if (value instanceof Error) {
      return {
        'text/plain': value.stack || value.toString(),
        'application/json': {
          name: value.name,
          message: value.message,
          stack: value.stack,
        },
      };
    }
    if (value instanceof Date) {
      return {
        'text/plain': value.toISOString(),
        'application/json': value.toISOString(),
      };
    }
    if (value instanceof RegExp) {
      return { 'text/plain': value.toString() };
    }
    if (value instanceof Map) {
      return {
        'text/plain': `Map(${value.size}) { ${Array.from(value, ([k, v]) => `${String(k)} => ${String(v)}`).join(', ')} }`,
        'application/json': Object.fromEntries(value),
      };
    }
    if (value instanceof Set) {
      return {
        'text/plain': `Set(${value.size}) { ${Array.from(value, String).join(', ')} }`,
        'application/json': Array.from(value),
      };
    }
    if (Array.isArray(value)) {
      return {
        'application/json': value,
        'text/plain': `[${value
          .slice(0, 10)
          .map((item) => this._previewValue(item))
          .join(', ')}${value.length > 10 ? `, ... (${value.length} items)` : ''}]`,
      };
    }
    if (isTypedArray(value)) {
      const length = value.length;
      const items = Array.from({ length: Math.min(length, 10) }, (_, index) => {
        const item = value[index];
        return typeof item === 'bigint' ? item.toString() : item;
      });
      return {
        'text/plain': `${value.constructor?.name || 'TypedArray'}(${length}) [${items
          .map((item) => this._previewValue(item))
          .join(', ')}${length > 10 ? `, ... (${length} items)` : ''}]`,
      };
    }

    try {
      return {
        'application/json': value,
        'text/plain': this._formatObjectPreview(value),
      };
    } catch {
      return {
        'text/plain': `${value.constructor?.name || 'Object'} { ${Object.keys(value).length} properties }`,
      };
    }
  }

  completeRequest(code: string, cursorPos: number): ICompletionResult {
    const lines = code.split('\n');
    let lineStart = 0;
    let line = '';
    let cursorInLine = 0;
    for (const candidate of lines) {
      if (cursorPos <= lineStart + candidate.length) {
        line = candidate;
        cursorInLine = cursorPos - lineStart;
        break;
      }
      lineStart += candidate.length + 1;
    }

    const prefix = line.slice(0, cursorInLine);
    const token = prefix.match(/[\w$]*$/)?.[0] ?? '';
    const expression = prefix.slice(0, prefix.length - token.length);
    // Member completion only when the dot directly precedes the token being typed;
    // a dot earlier on the line (`f(Math.PI + Ma`) must not swallow the operator.
    const dot = expression.endsWith('.') ? expression.length - 1 : -1;
    let root: any = this._globalScope;
    let partial = token;
    let cursorStart = lineStart + cursorInLine - token.length;
    if (dot >= 0) {
      const rootExpression = expression.slice(0, dot);
      partial = expression.slice(dot + 1) + token;
      cursorStart = lineStart + dot + 1;
      // Only a plain identifier/member chain is resolved, so that pressing Tab
      // never runs calls or other side effects that appear before the dot.
      const chain = rootExpression.match(MEMBER_CHAIN_PATTERN)?.[1];
      const resolved = chain ? this._resolveMemberChain(chain.split('.')) : undefined;
      if (!resolved) {
        return { matches: [], cursorStart, cursorEnd: cursorPos, status: 'error' };
      }
      root = resolved.value;
    }
    const tail = line.slice(cursorInLine).match(/^[\w$]*/)?.[0] ?? '';
    const matches = this._getAllProperties(root, partial);
    return { matches, cursorStart, cursorEnd: cursorPos + tail.length, status: 'ok' };
  }

  cleanStackTrace(error: Error, lineOffset: number): string[] {
    const frames: string[] = [];
    for (const line of (error.stack || '').split('\n')) {
      if (
        !line.trim() ||
        line.includes('makeAsyncFromCode') ||
        line.includes('new Function')
      ) {
        continue;
      }
      const match = line.match(/<anonymous>:(\d+):(\d+)/);
      if (!match) {
        continue;
      }
      const cellLine = Number(match[1]) - this._wrapperLineOffset + lineOffset;
      frames.push(
        line.replace(match[0], `<cell>:line ${cellLine}, column ${match[2]}`),
      );
    }
    return frames.length
      ? [`${error.name}: ${error.message}`, ...frames]
      : [`${error.name}: ${error.message}`];
  }

  async measureWrapperLineOffset(): Promise<void> {
    try {
      await this.makeAsyncFromCode(
        'throw new Error("__pyjs_line_probe__");',
      ).asyncFunction();
    } catch (error) {
      const match = String((error as Error).stack).match(/<anonymous>:(\d+):\d+/);
      if (match) {
        this._wrapperLineOffset = Number(match[1]) - 1;
      }
    }
  }

  private _handleLastStatement(
    code: string,
    ast: any,
  ): { withReturn: boolean; modifiedUserCode: string; extraReturnCode: string } {
    if (ast.body.length === 0) {
      return { withReturn: false, modifiedUserCode: code, extraReturnCode: '' };
    }
    const lastNode = ast.body[ast.body.length - 1];
    if (
      lastNode.type === 'ExpressionStatement' &&
      lastNode.expression.type !== 'AssignmentExpression'
    ) {
      // Wrap the whole statement, not just the expression node: the expression's
      // range excludes enclosing parentheses, so `(a, b)` must become `return (a, b);`.
      const start = lastNode.start;
      const end = lastNode.end;
      if (!code.slice(lastNode.expression.end, end).includes(';')) {
        return {
          withReturn: true,
          modifiedUserCode:
            code.slice(0, start) +
            `return ${code.slice(start, end)};` +
            code.slice(end),
          extraReturnCode: '',
        };
      }
    }
    return { withReturn: false, modifiedUserCode: code, extraReturnCode: '' };
  }

  private _rewriteTopLevelStatements(
    code: string,
    ast: any,
  ): {
    modifiedUserCode: string;
    codeAddToGlobalScope: string;
    hoistedCode: string;
    shadowedGlobals: string[];
  } {
    let modifiedUserCode = code;
    const codeAddToGlobalScope = '';
    const hoistedCode: string[] = [];
    const shadowedGlobals = new Set<string>();

    for (let i = ast.body.length - 1; i >= 0; i--) {
      const node = ast.body[i];
      if (node.type === 'ImportDeclaration') {
        const source = JSON.stringify(this._transformImportSource(node.source.value));
        if (!node.specifiers.length) {
          modifiedUserCode = this._replaceCode(
            modifiedUserCode,
            node.start,
            node.end,
            `await import(${source});${'\n'.repeat(
              (modifiedUserCode.slice(node.start, node.end).match(/\n/g) ?? []).length,
            )}`,
          );
          continue;
        }
        const binding = `__pyjsImport${i}`;
        let replacement = `const ${binding} = await import(${source});`;
        const destructured: string[] = [];
        const persistedNames: string[] = [];
        for (const specifier of node.specifiers) {
          let local: string;
          let imported: string;
          if (specifier.type === 'ImportDefaultSpecifier') {
            local = specifier.local.name;
            imported = 'default';
          } else if (specifier.type === 'ImportNamespaceSpecifier') {
            local = specifier.local.name;
            replacement += ` const ${local} = ${binding};`;
            if (this._protectedGlobals.has(local)) {
              shadowedGlobals.add(local);
            } else {
              persistedNames.push(local);
            }
            continue;
          } else {
            local = specifier.local.name;
            imported = specifier.imported.name ?? specifier.imported.value;
          }
          destructured.push(imported === local ? imported : `${imported}: ${local}`);
          if (this._protectedGlobals.has(local)) {
            shadowedGlobals.add(local);
          } else {
            persistedNames.push(local);
          }
        }
        if (destructured.length) {
          replacement += ` const { ${destructured.join(', ')} } = ${binding};`;
        }
        for (const name of persistedNames) {
          replacement += ` globalThis[${JSON.stringify(name)}] = ${name};`;
        }
        replacement += '\n'.repeat(
          (modifiedUserCode.slice(node.start, node.end).match(/\n/g) ?? []).length,
        );
        modifiedUserCode = this._replaceCode(
          modifiedUserCode,
          node.start,
          node.end,
          replacement,
        );
      } else {
        const names = this._declaredNames(node);
        const guardedNames = names.filter((name) => this._protectedGlobals.has(name));
        if (guardedNames.length) {
          guardedNames.forEach((name) => shadowedGlobals.add(name));
          if (node.type === 'VariableDeclaration') {
            modifiedUserCode = this._replaceCode(
              modifiedUserCode,
              node.start,
              node.end,
              this._rewriteGuardedVariableDeclaration(modifiedUserCode, node),
            );
          }
          continue;
        }
        if (node.type === 'FunctionDeclaration') {
          const factory = `__pyjsFunction${i}`;
          const source = modifiedUserCode.slice(node.start, node.end);
          modifiedUserCode = this._replaceCode(
            modifiedUserCode,
            node.start,
            node.end,
            `function ${factory}() { return ${source} }`,
          );
          hoistedCode.unshift(`${node.id.name} = ${factory}();`);
        } else if (node.type === 'ClassDeclaration') {
          const source = modifiedUserCode.slice(node.start, node.end);
          modifiedUserCode = this._replaceCode(
            modifiedUserCode,
            node.start,
            node.end,
            `${node.id.name} = ${source};`,
          );
        } else if (node.type === 'VariableDeclaration') {
          modifiedUserCode = this._replaceCode(
            modifiedUserCode,
            node.start,
            node.end,
            this._rewriteVariableDeclaration(modifiedUserCode, node),
          );
        }
      }
    }
    return {
      modifiedUserCode,
      codeAddToGlobalScope,
      hoistedCode: hoistedCode.join(' '),
      shadowedGlobals: Array.from(shadowedGlobals),
    };
  }

  private _declaredNames(node: any): string[] {
    const names: string[] = [];
    if (node.type === 'VariableDeclaration') {
      for (const declaration of node.declarations) {
        this._collectDeclaredIdentifiers(declaration.id, names);
      }
    } else if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'ClassDeclaration'
    ) {
      names.push(node.id.name);
    }
    return names;
  }

  private _collectDeclaredIdentifiers(pattern: any, names: string[]): void {
    if (!pattern) {
      return;
    }
    if (pattern.type === 'Identifier') {
      names.push(pattern.name);
    } else if (pattern.type === 'ObjectPattern') {
      for (const property of pattern.properties) {
        this._collectDeclaredIdentifiers(
          property.type === 'RestElement' ? property.argument : property.value,
          names,
        );
      }
    } else if (pattern.type === 'ArrayPattern') {
      pattern.elements.forEach((element: any) =>
        this._collectDeclaredIdentifiers(element, names),
      );
    } else if (pattern.type === 'AssignmentPattern') {
      this._collectDeclaredIdentifiers(pattern.left, names);
    } else if (pattern.type === 'RestElement') {
      this._collectDeclaredIdentifiers(pattern.argument, names);
    }
  }

  private _rewriteVariableDeclaration(code: string, node: any): string {
    const declarations = node.declarations;
    const last = declarations[declarations.length - 1];
    const isPattern = declarations[0].id.type !== 'Identifier';
    let rewritten = (isPattern ? ';(' : '').padEnd(node.kind.length);
    let position = node.start + node.kind.length;
    for (const declaration of declarations) {
      if (!declaration.init) {
        rewritten += `${code.substring(position, declaration.end)} = undefined`;
        position = declaration.end;
      }
    }
    rewritten += code.substring(position, last.end);
    rewritten += isPattern ? ')' : '';
    rewritten += code.substring(last.end, node.end);
    return rewritten.endsWith(';') ? rewritten : `${rewritten};`;
  }

  /**
   * Rewrites a declaration in which some names shadow protected globals.
   * Declarators that bind a protected name stay local declarations, and any other
   * names they bind are copied onto the global scope afterwards. The remaining
   * declarators become global assignments, as in `_rewriteVariableDeclaration`.
   * `let a = 1, name = 2` becomes `;   a = 1; let name = 2;`.
   */
  private _rewriteGuardedVariableDeclaration(code: string, node: any): string {
    let rewritten = ';'.padEnd(node.kind.length);
    let position = node.start + node.kind.length;
    node.declarations.forEach((declaration: any, index: number) => {
      let gap = code.substring(position, declaration.start);
      if (index > 0) {
        gap = this._replaceSeparatorComma(gap);
      }
      const source = code.substring(declaration.start, declaration.end);
      const names: string[] = [];
      this._collectDeclaredIdentifiers(declaration.id, names);
      const persisted = names.filter((name) => !this._protectedGlobals.has(name));
      if (persisted.length < names.length) {
        rewritten += `${gap}${node.kind} ${source}`;
        for (const name of persisted) {
          rewritten += `; globalThis[${JSON.stringify(name)}] = ${name}`;
        }
      } else if (declaration.id.type === 'Identifier') {
        rewritten += `${gap}${source}${declaration.init ? '' : ' = undefined'}`;
      } else {
        rewritten += `${gap}(${source})`;
      }
      position = declaration.end;
    });
    rewritten += code.substring(position, node.end);
    return rewritten.endsWith(';') ? rewritten : `${rewritten};`;
  }

  /** Replaces the `,` between two declarators with `;`, skipping comments. */
  private _replaceSeparatorComma(gap: string): string {
    for (let i = 0; i < gap.length; i++) {
      if (gap.startsWith('//', i)) {
        const end = gap.indexOf('\n', i);
        i = end < 0 ? gap.length : end;
      } else if (gap.startsWith('/*', i)) {
        const end = gap.indexOf('*/', i + 2);
        i = end < 0 ? gap.length : end + 1;
      } else if (gap[i] === ',') {
        return `${gap.slice(0, i)};${gap.slice(i + 1)}`;
      }
    }
    return gap;
  }

  private _transformImportSource(source: string): string {
    if (/^(?:[a-zA-Z][\w+.-]*:|\/\/|\.{1,2}\/|\/|#)/.test(source)) {
      return source;
    }
    const queryIndex = source.search(/[?#]/);
    const path = queryIndex < 0 ? source : source.slice(0, queryIndex);
    const suffix = queryIndex < 0 ? '' : source.slice(queryIndex);
    const npmPath =
      path.startsWith('npm/') || path.startsWith('gh/') ? path : `npm/${path}`;
    let url = new URL(npmPath, 'https://cdn.jsdelivr.net/').toString() + suffix;
    if (!['.js', '.mjs', '.cjs', '.wasm', '+esm'].some((end) => path.endsWith(end))) {
      const split = url.search(/[?#]/);
      const urlPath = split < 0 ? url : url.slice(0, split);
      const urlSuffix = split < 0 ? '' : url.slice(split);
      url = `${urlPath}${urlPath.endsWith('/') ? '+esm' : '/+esm'}${urlSuffix}`;
    }
    return url;
  }

  /**
   * Walks a dotted chain of data properties without invoking user-defined getters.
   */
  private _resolveMemberChain(names: string[]): { value: any } | undefined {
    let current: any = this._globalScope;
    for (const name of names) {
      if (current === null || current === undefined) {
        return undefined;
      }
      const descriptor = this._findPropertyDescriptor(current, name);
      if (!descriptor) {
        return undefined;
      }
      if (!('value' in descriptor)) {
        return undefined;
      }
      try {
        current = descriptor.value;
      } catch {
        return undefined;
      }
    }
    return current === null || current === undefined ? undefined : { value: current };
  }

  private _findPropertyDescriptor(
    target: any,
    name: string,
  ): PropertyDescriptor | undefined {
    let current: any = target;
    while (current !== null && current !== undefined) {
      const descriptor = Object.getOwnPropertyDescriptor(current, name);
      if (descriptor) {
        return descriptor;
      }
      current = Object.getPrototypeOf(current);
    }
    return undefined;
  }

  private _createScopedFunction(...args: string[]): (...values: any[]) => any {
    return this._globalScope.Function(...args);
  }

  private _replaceCode(
    code: string,
    start: number,
    end: number,
    replacement: string,
  ): string {
    return code.slice(0, start) + replacement + code.slice(end);
  }

  private _getCustomMimeBundle(value: any): IMimeBundle | null {
    if (typeof value._toMime === 'function') {
      try {
        const result = value._toMime();
        if (result && typeof result === 'object') {
          return result;
        }
      } catch {
        // A broken custom representation should not prevent plain output.
      }
    }
    const methods: [string, string][] = [
      ['_toHtml', 'text/html'],
      ['_toSvg', 'image/svg+xml'],
      ['_toPng', 'image/png'],
      ['_toJpeg', 'image/jpeg'],
      ['_toMarkdown', 'text/markdown'],
      ['_toLatex', 'text/latex'],
    ];
    const bundle: IMimeBundle = {};
    for (const [method, mime] of methods) {
      if (typeof value[method] === 'function') {
        try {
          const result = value[method]();
          if (typeof result === 'string') {
            bundle[mime] = result;
          }
        } catch {
          // A broken custom representation should not prevent plain output.
        }
      }
    }
    if (!Object.keys(bundle).length) {
      return null;
    }
    try {
      bundle['text/plain'] =
        typeof value.inspect === 'function' ? value.inspect() : String(value);
    } catch {
      bundle['text/plain'] = String(value);
    }
    return bundle;
  }

  private _escapeHtml(value: string): string {
    return value.replace(
      /[&<>"']/g,
      (char) =>
        ({
          '&': '&amp;',
          '<': '&lt;',
          '>': '&gt;',
          '"': '&quot;',
          "'": '&#39;',
        })[char] as string,
    );
  }

  private _previewValue(value: any): string {
    if (value === null) {
      return 'null';
    }
    if (value === undefined) {
      return 'undefined';
    }
    if (typeof value === 'string') {
      return `'${value}'`;
    }
    if (Array.isArray(value)) {
      return `Array(${value.length})`;
    }
    if (typeof value === 'object') {
      return '{...}';
    }
    return String(value);
  }

  private _formatObjectPreview(value: object): string {
    const keys = Object.keys(value);
    const name = (value as any).constructor?.name;
    const prefix = name && name !== 'Object' ? `${name} ` : '';
    const entries = keys.slice(0, 5).map((key) => {
      try {
        return `${key}: ${this._previewValue((value as any)[key])}`;
      } catch {
        return `${key}: <error>`;
      }
    });
    return `${prefix}{ ${entries.join(', ')}${keys.length > 5 ? ', ...' : ''} }`;
  }

  private _getAllProperties(value: any, prefix: string): string[] {
    const names = new Set<string>();
    let current = value;
    while (current !== null && current !== undefined) {
      try {
        Object.getOwnPropertyNames(current).forEach((name) => names.add(name));
        current = Object.getPrototypeOf(current);
      } catch {
        break;
      }
    }
    const exact = Array.from(names).filter((name) => name.startsWith(prefix));
    const insensitive = Array.from(names).filter(
      (name) =>
        name.toLowerCase().startsWith(prefix.toLowerCase()) && !name.startsWith(prefix),
    );
    return [...exact.sort(), ...insensitive.sort()];
  }

  private _protectedGlobals = new Set<string>();
  private _wrapperLineOffset = 2;
}
