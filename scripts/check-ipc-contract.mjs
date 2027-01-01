import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const root = path.resolve(import.meta.dirname, '..');
const rustSrcRoot = path.join(root, 'src-tauri', 'src');
const tsSrcRoot = path.join(root, 'src');

const INJECTED_TYPE_PATTERN =
  /(?:^|[^A-Za-z0-9_])(?:AppHandle|Window|WebviewWindow|Webview|State|Request|Channel|Runtime)(?:[^A-Za-z0-9_]|$)/;
const OPTIONAL_TYPE_PATTERN = /^(?:(?:std|core)::option::)?Option\s*</;
const INVOKE_CALLEES = new Set(['invoke', 'tauriInvoke', 'invokeNativeMedia']);

function snakeToCamel(name) {
  return name.replace(/_([a-z0-9])/g, (_, char) => char.toUpperCase());
}

function stripRustComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

function extractBalanced(source, openIndex, openChar, closeChar) {
  let depth = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    const ch = source[index];
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex + 1, index);
    }
  }
  return null;
}

const OPEN_DELIMITERS = new Set(['<', '(', '[', '{']);
const CLOSE_DELIMITERS = new Set(['>', ')', ']', '}']);

function splitTopLevelParams(paramList) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < paramList.length; index += 1) {
    const ch = paramList[index];
    if (OPEN_DELIMITERS.has(ch)) depth += 1;
    else if (CLOSE_DELIMITERS.has(ch)) depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(paramList.slice(start, index).trim());
      start = index + 1;
    }
  }
  const tail = paramList.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function parseParam(rawParam, keepSnakeCase) {
  const cleaned = rawParam.replace(/#\[[^\]]*\]/g, '').trim();
  const colonIndex = cleaned.indexOf(':');
  if (colonIndex === -1) return null;
  const rawName = cleaned
    .slice(0, colonIndex)
    .replace(/^mut\s+/, '')
    .trim();
  const rawType = cleaned.slice(colonIndex + 1).trim();
  if (!rawName || INJECTED_TYPE_PATTERN.test(rawType)) return null;
  return {
    name: keepSnakeCase ? rawName : snakeToCamel(rawName),
    required: !OPTIONAL_TYPE_PATTERN.test(rawType),
  };
}

function extractRegisteredCommands(libSource) {
  const clean = stripRustComments(libSource);
  const marker = clean.indexOf('tauri::generate_handler![');
  if (marker === -1) throw new Error('Could not locate tauri::generate_handler![...] in lib.rs');
  const openBracket = clean.indexOf('[', marker);
  const body = extractBalanced(clean, openBracket, '[', ']');
  if (!body) throw new Error('Unbalanced tauri::generate_handler![...] in lib.rs');
  return body
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => entry.split('::').at(-1));
}

function parseParamsFromBlock(paramBlock, attrArgs) {
  const keepSnakeCase = /rename_all\s*=\s*"snake_case"/.test(attrArgs);
  const all = new Set();
  const required = new Set();
  for (const rawParam of splitTopLevelParams(paramBlock)) {
    const param = parseParam(rawParam, keepSnakeCase);
    if (!param) continue;
    all.add(param.name);
    if (param.required) required.add(param.name);
  }
  return { all, required };
}

function cloneParamSpec(spec) {
  return { all: new Set(spec.all), required: new Set(spec.required) };
}

function extractMacroCommandTemplates(cleanSource) {
  const templates = new Map();
  const macroPattern = /macro_rules!\s+([a-zA-Z0-9_]+)\s*\{/g;
  const cmdPattern =
    /#\[tauri::command(?:\(([^)]*)\))?\](?:\s*#\[[^\]]*\])*\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+\$[a-zA-Z0-9_]+\s*\(/;
  for (const match of cleanSource.matchAll(macroPattern)) {
    const macroName = match[1];
    const openBrace = match.index + match[0].length - 1;
    const body = extractBalanced(cleanSource, openBrace, '{', '}');
    if (!body) continue;
    const cmdMatch = cmdPattern.exec(body);
    if (!cmdMatch) continue;
    const openParen = cmdMatch.index + cmdMatch[0].length - 1;
    const paramBlock = extractBalanced(body, openParen, '(', ')');
    if (paramBlock !== null) {
      templates.set(macroName, parseParamsFromBlock(paramBlock, cmdMatch[1] ?? ''));
    }
  }
  return templates;
}

function extractMacroInvocations(cleanSource, templates, commands) {
  for (const [macroName, params] of templates) {
    const invokePattern = new RegExp(`\\b${macroName}!\\s*\\(\\s*([a-zA-Z0-9_]+)`, 'g');
    for (const match of cleanSource.matchAll(invokePattern)) {
      commands.set(match[1], cloneParamSpec(params));
    }
  }
}

export function extractRustCommandsFromFile(source, commands = new Map()) {
  const clean = stripRustComments(source);
  const pattern =
    /#\[tauri::command(?:\(([^)]*)\))?\](?:\s*#\[[^\]]*\])*\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([a-zA-Z0-9_]+)\s*(?:<[^>]*>)?\s*\(/g;
  for (const match of clean.matchAll(pattern)) {
    const openParen = match.index + match[0].length - 1;
    const paramBlock = extractBalanced(clean, openParen, '(', ')');
    if (paramBlock === null) continue;
    commands.set(match[2], parseParamsFromBlock(paramBlock, match[1] ?? ''));
  }
  const templates = extractMacroCommandTemplates(clean);
  if (templates.size > 0) extractMacroInvocations(clean, templates, commands);
  return commands;
}

async function collectFiles(directory, predicate, results = []) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await collectFiles(entryPath, predicate, results);
    } else if (predicate(entryPath, entry.name)) {
      results.push(entryPath);
    }
  }
  return results;
}

function getCalleeName(expression) {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return null;
}

function getStringLiteralValue(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

function getObjectPropertyKey(prop) {
  if (ts.isSpreadAssignment(prop)) return null;
  if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) return null;
  const { name } = prop;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return null;
}

function unwrapExpression(expr) {
  let current = expr;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current)) {
    current = current.expression;
  }
  return current;
}

function collectConditionalObjectLiterals(expr, out) {
  const unwrapped = unwrapExpression(expr);
  if (ts.isObjectLiteralExpression(unwrapped)) {
    out.push(unwrapped);
    return true;
  }
  if (ts.isConditionalExpression(unwrapped)) {
    const whenTrueStatic = collectConditionalObjectLiterals(unwrapped.whenTrue, out);
    const whenFalseStatic = collectConditionalObjectLiterals(unwrapped.whenFalse, out);
    return whenTrueStatic && whenFalseStatic;
  }
  if (
    ts.isBinaryExpression(unwrapped) &&
    unwrapped.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
  ) {
    return collectConditionalObjectLiterals(unwrapped.right, out);
  }
  return false;
}

function validateObjectKeys(objLiteral, commandName, expected, location, errors) {
  const providedKeys = new Set();
  let hasOpaqueSpread = false;

  for (const prop of objLiteral.properties) {
    if (ts.isSpreadAssignment(prop)) {
      const nestedLiterals = [];
      if (!collectConditionalObjectLiterals(prop.expression, nestedLiterals)) {
        hasOpaqueSpread = true;
      }
      for (const nested of nestedLiterals) {
        validateObjectKeys(nested, commandName, expected, location, errors);
      }
      continue;
    }
    const key = getObjectPropertyKey(prop);
    if (key === null) continue;
    providedKeys.add(key);
    if (!expected.all.has(key)) {
      const expectedList = [...expected.all].sort().join(', ') || '(none)';
      errors.push(
        `${location}: invoke('${commandName}') passes unknown key '${key}' (Rust expects: ${expectedList})`
      );
    }
  }

  return { providedKeys, hasOpaqueSpread };
}

function checkPayload(argNode, commandName, expected, location, errors) {
  if (!argNode) {
    if (expected.required.size > 0) {
      const missing = [...expected.required].sort().join(', ');
      errors.push(`${location}: invoke('${commandName}') omits required parameter(s): ${missing}`);
    }
    return;
  }

  const unwrapped = unwrapExpression(argNode);
  if (!ts.isObjectLiteralExpression(unwrapped)) return;

  const { providedKeys, hasOpaqueSpread } = validateObjectKeys(
    unwrapped,
    commandName,
    expected,
    location,
    errors
  );

  if (!hasOpaqueSpread && expected.required.size > 0) {
    const missing = [...expected.required].filter((param) => !providedKeys.has(param)).sort();
    if (missing.length > 0) {
      errors.push(
        `${location}: invoke('${commandName}') is missing required parameter(s): ${missing.join(', ')}`
      );
    }
  }
}

function delegatesToInvoke(body, commandParamName) {
  let found = false;
  function walk(node) {
    if (found) return;
    if (ts.isCallExpression(node) && INVOKE_CALLEES.has(getCalleeName(node.expression))) {
      const firstArg = node.arguments[0];
      if (firstArg && ts.isIdentifier(firstArg) && firstArg.text === commandParamName) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, walk);
  }
  walk(body);
  return found;
}

function isInvokeWrapperFunction(fnNode) {
  if (!fnNode.body || fnNode.parameters.length === 0) return false;
  const firstParam = fnNode.parameters[0].name;
  return ts.isIdentifier(firstParam) && delegatesToInvoke(fnNode.body, firstParam.text);
}

function collectVariableWrappers(stmt, wrappers) {
  for (const decl of stmt.declarationList.declarations) {
    if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
    const init = decl.initializer;
    const isFn = ts.isArrowFunction(init) || ts.isFunctionExpression(init);
    if (isFn && isInvokeWrapperFunction(init)) {
      wrappers.add(decl.name.text);
    }
  }
}

function collectLocalInvokeWrappers(sourceFile) {
  const wrappers = new Set();
  for (const stmt of sourceFile.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && isInvokeWrapperFunction(stmt)) {
      wrappers.add(stmt.name.text);
    } else if (ts.isVariableStatement(stmt)) {
      collectVariableWrappers(stmt, wrappers);
    }
  }
  return wrappers;
}

function checkInvokeCall(
  node,
  sourceFile,
  relativePath,
  registered,
  rustCommands,
  localWrappers,
  errors
) {
  if (!ts.isCallExpression(node)) return 0;
  const callee = getCalleeName(node.expression);
  const isDirectInvoke = callee !== null && INVOKE_CALLEES.has(callee);
  const isLocalWrapper =
    ts.isIdentifier(node.expression) && localWrappers.has(node.expression.text);
  if (!isDirectInvoke && !isLocalWrapper) {
    return 0;
  }
  const commandName = getStringLiteralValue(node.arguments[0]);
  if (commandName === null) return 0;
  const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  const location = `${relativePath}:${line + 1}`;
  if (!registered.has(commandName)) {
    errors.push(`${location}: command '${commandName}' is not registered in lib.rs`);
    return 1;
  }
  const expected = rustCommands.get(commandName);
  if (expected) {
    checkPayload(node.arguments[1], commandName, expected, location, errors);
  }
  return 1;
}

export function inspectTsFile(filePath, sourceText, registered, rustCommands, errors) {
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const relativePath = path.relative(root, filePath).replaceAll('\\', '/');
  const localWrappers = collectLocalInvokeWrappers(sourceFile);
  let callCount = 0;

  function visit(node) {
    callCount += checkInvokeCall(
      node,
      sourceFile,
      relativePath,
      registered,
      rustCommands,
      localWrappers,
      errors
    );
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return callCount;
}

async function main() {
  const libSource = await fs.readFile(path.join(rustSrcRoot, 'lib.rs'), 'utf8');
  const registeredList = extractRegisteredCommands(libSource);
  const registered = new Set(registeredList);

  const rustFiles = await collectFiles(rustSrcRoot, (_, name) => name.endsWith('.rs'));
  const rustCommands = new Map();
  for (const file of rustFiles) {
    extractRustCommandsFromFile(await fs.readFile(file, 'utf8'), rustCommands);
  }

  const errors = [];
  for (const cmd of registered) {
    if (!rustCommands.has(cmd)) {
      errors.push(`src-tauri/src/lib.rs: registered command '${cmd}' has no #[tauri::command] fn`);
    }
  }

  const tsFiles = await collectFiles(tsSrcRoot, (fullPath, name) => {
    const normalized = fullPath.replaceAll('\\', '/');
    if (normalized.includes('/src/test/')) return false;
    if (/\.(?:test|spec)\.(?:ts|tsx)$/.test(name)) return false;
    return /\.(?:ts|tsx)$/.test(name);
  });

  let totalCalls = 0;
  for (const file of tsFiles) {
    const content = await fs.readFile(file, 'utf8');
    totalCalls += inspectTsFile(file, content, registered, rustCommands, errors);
  }

  if (errors.length > 0) {
    console.error(`IPC contract violations (${errors.length}):`);
    for (const error of errors) console.error(`  - ${error}`);
    process.exitCode = 1;
    return;
  }

  console.log(
    `IPC contract check passed (${registered.size} registered commands, ${totalCalls} invoke sites verified)`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
