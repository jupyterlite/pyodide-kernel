// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.
// Ported from jupyterlite/javascript-kernel at 87b95a66ed161d4bcfaba77a2a7ee818e956612a.

import type Pyodide from 'pyodide';

import { JavaScriptExecutor } from './executor';

interface IExecuteOptions {
  lineOffset: number;
  executionCount: number;
}

interface IOkResult {
  status: 'ok';
  value?: unknown;
  mime?: Record<string, unknown>;
  pyproxy?: unknown;
}

interface IErrorResult {
  status: 'error';
  name: string;
  message: string;
  traceback: string[];
}

type IExecuteResult = IOkResult | IErrorResult;

type IConsoleMethod =
  'log' | 'info' | 'debug' | 'dir' | 'table' | 'trace' | 'warn' | 'error';

function codePointOffsetToUtf16(code: string, offset: number): number {
  let codePoints = 0;
  let utf16Offset = 0;
  for (const character of code) {
    if (codePoints >= offset) {
      break;
    }
    codePoints++;
    utf16Offset += character.length;
  }
  return utf16Offset;
}

function utf16OffsetToCodePoint(code: string, offset: number): number {
  let codePoints = 0;
  let utf16Offset = 0;
  for (const character of code) {
    if (utf16Offset + character.length > offset) {
      break;
    }
    utf16Offset += character.length;
    codePoints++;
  }
  return codePoints;
}

export class PyjsRuntime {
  constructor(private readonly _pyodide: Pyodide.PyodideAPI) {}

  init(userNamespace: any, write: any): void {
    if (this._initialized) {
      return;
    }

    this._executor = new JavaScriptExecutor(globalThis as Record<string, any>);
    this._executor.snapshotGlobals();
    this._ready = this._executor.measureWrapperLineOffset();
    this._userNamespace = this._isPyProxy(userNamespace)
      ? userNamespace.copy()
      : userNamespace;
    this._write = this._isPyProxy(write) ? write.copy() : write;
    this._publishDisplay = this._pyodide.runPython(
      'from IPython.display import publish_display_data\npublish_display_data',
    );
    (globalThis as Record<string, any>).py = {
      get: (name: string) => this._getPythonValue(name),
      proxy: (name: string) => this._getPythonProxy(name),
      set: (name: string, value: unknown) => this._setPythonValue(name, value),
      has: (name: string) => this._userNamespace.has(name),
      keys: () =>
        Array.from(this._userNamespace.keys()).filter(
          (name: unknown) => !String(name).startsWith('_'),
        ),
      display: (value: unknown) => this._display(value),
    };
    this._initialized = true;
  }

  async execute(code: string, options: IExecuteOptions): Promise<IExecuteResult> {
    let lineOffset = 1;
    try {
      await this._ready;
      lineOffset = this._getLineOffset(options);
      const { asyncFunction, withReturn, shadowedGlobals } =
        this._executor.makeAsyncFromCode(code);
      for (const name of shadowedGlobals) {
        this._write(
          'stderr',
          `pyjs: '${name}' shadows a worker global; it is local to this cell and not persisted.\n`,
        );
      }

      this._setupConsoleOverrides();
      try {
        const result = await asyncFunction.call(globalThis);
        if (!withReturn || result === undefined) {
          return { status: 'ok' };
        }
        if (this._isPyProxy(result)) {
          return { status: 'ok', pyproxy: result };
        }
        return {
          status: 'ok',
          value: result,
          mime: this._executor.getMimeBundle(result),
        };
      } finally {
        this._restoreConsoleOverrides();
      }
    } catch (error) {
      return this._errorResult(error, lineOffset);
    }
  }

  complete(code: string, cursorPos: number): Record<string, unknown> {
    const result = this._executor.completeRequest(
      code,
      codePointOffsetToUtf16(code, cursorPos),
    );
    return {
      matches: result.matches,
      cursor_start: utf16OffsetToCodePoint(code, result.cursorStart),
      cursor_end: utf16OffsetToCodePoint(code, result.cursorEnd),
      metadata: {},
      status: result.status,
    };
  }

  private _errorResult(error: unknown, lineOffset: number): IErrorResult {
    const normalized = this._normalizeError(error);
    if (normalized.name === 'SyntaxError') {
      const syntaxError = error as Error & {
        line?: number;
        column?: number;
        loc?: { line?: number; column?: number };
      };
      const line = syntaxError.line ?? syntaxError.loc?.line;
      const column = syntaxError.column ?? syntaxError.loc?.column;
      const location =
        line === undefined ? '' : ` (line ${line + lineOffset}, column ${column ?? 1})`;
      return {
        status: 'error',
        name: normalized.name,
        message: normalized.message,
        traceback: [`${normalized.name}: ${normalized.message}${location}`],
      };
    }
    return {
      status: 'error',
      name: normalized.name,
      message: normalized.message,
      traceback: this._executor.cleanStackTrace(normalized, lineOffset),
    };
  }

  private _normalizeError(error: unknown): Error {
    if (error instanceof Error) {
      return error;
    }
    if (error && typeof error === 'object') {
      const thrown = error as { name?: unknown; message?: unknown; stack?: unknown };
      const normalized = new Error(
        typeof thrown.message === 'string' ? thrown.message : String(error),
      );
      normalized.name = typeof thrown.name === 'string' ? thrown.name : 'Error';
      if (typeof thrown.stack === 'string') {
        normalized.stack = thrown.stack;
      }
      return normalized;
    }
    return new Error(String(error));
  }

  private _getLineOffset(options: IExecuteOptions): number {
    const optionObject = options as any;
    const getter = optionObject?.get;
    const value =
      typeof getter === 'function'
        ? getter.call(optionObject, 'lineOffset')
        : optionObject?.lineOffset;
    return Number(value ?? 1);
  }

  private _setupConsoleOverrides(): void {
    const scopeConsole = globalThis.console;
    if (!scopeConsole || this._originalConsole) {
      return;
    }
    this._activeConsoleCapture = true;
    const methods: IConsoleMethod[] = [
      'log',
      'info',
      'debug',
      'dir',
      'table',
      'trace',
      'warn',
      'error',
    ];
    this._originalConsole = {} as Record<IConsoleMethod, (...args: any[]) => void>;
    for (const method of methods) {
      this._originalConsole[method] = scopeConsole[method].bind(scopeConsole);
    }

    const originalConsole = this._originalConsole;
    const write = (stream: 'stdout' | 'stderr', args: any[]) => {
      if (!this._activeConsoleCapture) {
        originalConsole[stream === 'stderr' ? 'error' : 'log'](...args);
        return;
      }
      this._write(stream, `${args.map((value) => this._toText(value)).join(' ')}\n`);
    };
    scopeConsole.log = (...args: any[]) => write('stdout', args);
    scopeConsole.info = scopeConsole.log;
    scopeConsole.debug = scopeConsole.log;
    scopeConsole.dir = scopeConsole.log;
    scopeConsole.table = scopeConsole.log;
    scopeConsole.trace = scopeConsole.log;
    scopeConsole.warn = (...args: any[]) => write('stderr', args);
    scopeConsole.error = scopeConsole.warn;
  }

  private _restoreConsoleOverrides(): void {
    if (!this._originalConsole) {
      return;
    }
    this._activeConsoleCapture = false;
    const scopeConsole = globalThis.console;
    for (const method of Object.keys(this._originalConsole) as IConsoleMethod[]) {
      scopeConsole[method] = this._originalConsole[method];
    }
    this._originalConsole = null;
  }

  private _toText(value: unknown): string {
    if (typeof value === 'string') {
      return value;
    }
    try {
      const plain = this._executor.getMimeBundle(value)['text/plain'];
      return typeof plain === 'string' ? plain : String(value);
    } catch {
      return '[Unprintable value]';
    }
  }

  private _getPythonProxy(name: string): any {
    if (!this._userNamespace.has(name)) {
      throw new ReferenceError(`Python name '${name}' is not defined`);
    }
    const value = this._userNamespace.get(name);
    return this._isPyProxy(value) ? value.copy() : value;
  }

  private _getPythonValue(name: string): any {
    const value = this._getPythonProxy(name);
    if (!this._isPyProxy(value)) {
      return value === null ? undefined : value;
    }
    const converted = value.toJs({ dict_converter: Object.fromEntries });
    if (converted === null) {
      value.destroy();
      return undefined;
    }
    if (this._isPyProxy(converted)) {
      const result = converted.copy();
      value.destroy();
      return result;
    }

    value.destroy();
    return converted;
  }

  private _isPyProxy(value: unknown): boolean {
    return value instanceof this._pyodide.ffi.PyProxy;
  }

  private _setPythonValue(name: string, value: unknown): void {
    const converted = this._isPyProxy(value) ? value : this._pyodide.toPy(value);
    this._userNamespace.set(name, converted);
    if (converted !== value && this._isPyProxy(converted)) {
      converted.destroy();
    }
  }

  private _display(value: unknown): void {
    const bundle = this._pyodide.toPy(this._executor.getMimeBundle(value));
    try {
      this._publishDisplay(bundle);
    } finally {
      bundle.destroy();
    }
  }

  private _executor!: JavaScriptExecutor;
  private _userNamespace: any;
  private _write!: (name: 'stdout' | 'stderr', text: string) => void;
  private _publishDisplay: any;
  private _initialized = false;
  private _ready: Promise<void> = Promise.resolve();
  private _activeConsoleCapture = false;
  private _originalConsole: Record<IConsoleMethod, (...args: any[]) => void> | null =
    null;
}
