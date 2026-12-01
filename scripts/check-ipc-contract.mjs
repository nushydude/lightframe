import fs from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';

const root = path.resolve(import.meta.dirname, '..');
const rustSrcRoot = path.join(root, 'src-tauri', 'src');
const tsSrcRoot = path.join(root, 'src');

const INJECTED_TYPE_PATTERN =
  /(?:^|[^A-Za-z0-9_])(?:AppHandle|Window|WebviewWindow|State|Request|Channel|Runtime)(?:[^A-Za-z0-9_]|$)/;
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

function parseParamName(rawParam, keepSnakeCase) {
  const cleaned = rawParam.replace(/#\[[^\]]*\]/g, '').trim();
  const colonIndex = cleaned.indexOf(':');
  if (colonIndex === -1) return null;
  const rawName = cleaned
    .slice(0, colonIndex)
    .replace(/^mut\s+/, '')
    .trim();
  const rawType = cleaned.slice(colonIndex + 1).trim();
  if (!rawName || INJECTED_TYPE_PATTERN.test(rawType)) return null;
  return keepSnakeCase ? rawName : snakeToCamel(rawName);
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
  const params = new Set();
  for (const rawParam of splitTopLevelParams(paramBlock)) {
    const paramName = parseParamName(rawParam, keepSnakeCase);
    if (paramName) params.add(paramName);
  }
  return params;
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
      commands.set(match[1], new Set(params));
    }
  }
}

function extractRustCommandsFromFile(source, commands) {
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

function checkPayloadKeys(argNode, commandName, expectedParams, location, errors) {
  if (!argNode || !ts.isObjectLiteralExpression(argNode)) return;
  for (const prop of argNode.properties) {
    const key = getObjectPropertyKey(prop);
    if (key !== null && !expectedParams.has(key)) {
      const expected = [...expectedParams].sort().join(', ') || '(none)';
      errors.push(
        `${location}: invoke('${commandName}') passes unknown key '${key}' (Rust expects: ${expected})`
      );
    }
  }
}

function checkInvokeCall(node, sourceFile, relativePath, registered, rustCommands, errors) {
  if (!ts.isCallExpression(node) || !INVOKE_CALLEES.has(getCalleeName(node.expression))) {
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
  const expectedParams = rustCommands.get(commandName);
  if (expectedParams) {
    checkPayloadKeys(node.arguments[1], commandName, expectedParams, location, errors);
  }
  return 1;
}

function inspectTsFile(filePath, sourceText, registered, rustCommands, errors) {
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const relativePath = path.relative(root, filePath).replaceAll('\\', '/');
  let callCount = 0;

  function visit(node) {
    callCount += checkInvokeCall(node, sourceFile, relativePath, registered, rustCommands, errors);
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

await main();
